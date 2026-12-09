require('dotenv').config({ quiet: true });
process.env.TZ = process.env.TZ || 'Asia/Kolkata';

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const { db, getSetting, setSetting } = require('./db');
const queue = require('./queue');
const notifier = require('./notifier');
const ai = require('./ai');
const whatsapp = require('./whatsapp');
const QRCode = require('qrcode');
const specialties = require('./specialties');
const security = require('./security');
const T = require('./time');

const PORT = Number(process.env.PORT || 3000);
const CLINIC_NAME = process.env.CLINIC_NAME || 'Our Clinic';
const ADMIN_PIN = process.env.ADMIN_PIN || '';

// signing secret for doctor sessions (persisted so restarts don't log everyone out)
const SECRET = process.env.SESSION_SECRET || getSetting('session_secret') || (() => { const s = crypto.randomBytes(32).toString('hex'); setSetting('session_secret', s); return s; })();

// the data folder must be writable (non-root container): fail loudly with the fix instead of random errors
try { require('fs').accessSync(path.dirname(process.env.DB_PATH || path.join(__dirname, '..', 'data', 'clinic.db')), require('fs').constants.W_OK); }
catch { console.error('Data folder is not writable. On the server run:  sudo chown -R 1000:1000 ./data'); process.exit(1); }

security.migratePins();   // hash PINs saved by older versions

// seed a first doctor so the app works out of the box (a weak seed PIN must be changed at first login)
if (!db.prepare('SELECT COUNT(*) c FROM doctors').get().c) {
  queue.createDoctor({ name: process.env.SEED_DOCTOR_NAME || 'Dr. Sharma', specialty: 'General Physician', pin: process.env.SEED_DOCTOR_PIN || '1234', allowWeakPin: true });
  console.log('Seeded first doctor (id 1). You will be asked to set a new PIN at first login.');
}

// optional secrets must be strong enough to be worth having
const INTEGRATION_KEY = process.env.INTEGRATION_KEY || '';
if (INTEGRATION_KEY && INTEGRATION_KEY.length < 24) console.warn('INTEGRATION_KEY is shorter than 24 characters – WhatsApp bot endpoint stays disabled until you set a longer one.');
if (ADMIN_PIN && ADMIN_PIN.length < 8) console.warn('ADMIN_PIN is shorter than 8 characters – admin endpoint stays disabled.');

const app = express();
app.disable('x-powered-by');
// Behind nginx/Caddy + Docker every request comes from the proxy's IP. Trust private proxies so req.ip is the
// real patient IP; otherwise rate limits would be shared by ALL users (10 bookings/min for the whole clinic).
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal');
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: process.env.CORS_ORIGIN || false } });
const VAPID_PUBLIC = notifier.init(io);

app.use(security.headers);
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- helpers ----------
const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)); } catch (e) {
    let code = Number.isInteger(e.code) ? e.code : 500;
    let message = e.message;
    if (code === 500 && /UNIQUE constraint/i.test(e.message || '')) { code = 409; message = 'That token was just taken by someone else. Please try again.'; }
    if (code === 500) console.error(e);
    res.status(code).json({ error: code === 500 ? 'Server error' : message });
  }
};

function signSession(doctorId) {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 14; // 14 days
  const ver = db.prepare('SELECT session_version v FROM doctors WHERE id=?').get(doctorId)?.v || 1;
  const body = `${doctorId}.${ver}.${exp}`;
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex');
  return `${body}.${sig}`;
}
function verifySession(tok) {
  const [id, ver, exp, sig] = String(tok || '').split('.');
  if (!id || !ver || !exp || !sig) return null;
  const good = crypto.createHmac('sha256', SECRET).update(`${id}.${ver}.${exp}`).digest('hex');
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  if (Date.now() > Number(exp)) return null;
  const row = db.prepare('SELECT session_version v FROM doctors WHERE id=?').get(Number(id));
  if (!row || String(row.v || 1) !== ver) return null;      // PIN changed or doctor removed
  return Number(id);
}
function doctorAuth(req, res, next) {
  const id = verifySession((req.headers.authorization || '').replace(/^Bearer /, ''));
  if (!id) return res.status(401).json({ error: 'Please log in again' });
  req.doctorId = id;
  // a weak / default PIN must be replaced before the dashboard can be used
  const must = db.prepare('SELECT must_change_pin m FROM doctors WHERE id=?').get(id)?.m;
  if (must && !(req.path === '/me' || (req.path === '/settings' && req.method === 'PUT' && req.body && req.body.pin))) {
    return res.status(403).json({ error: 'Please set a new PIN first', mustChangePin: true });
  }
  // audit every change a doctor/staff makes (PIN and note text are not stored)
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const { pin, notes, messages, ...rest } = req.body || {};
      const m = req.path.match(/\/(\d+)$/);
      security.audit(req, `${req.method} ${req.path.replace(/\/\d+$/, '/:id')}`, { tokenId: m ? Number(m[1]) : null, ...rest, ...(pin ? { pinChanged: true } : {}) });
    });
  }
  next();
}

// simple in-memory rate limit (per real client IP; see 'trust proxy' above)
const hits = new Map(); // key -> { windowMs, times[] }
function rateLimit(max, windowMs, name = '') {
  return (req, res, next) => {
    const k = `${name || req.route?.path || req.path}:${windowMs}:${req.ip}`; const now = Date.now();
    const e = hits.get(k) || { windowMs, times: [] };
    e.times = e.times.filter((t) => now - t < windowMs); e.times.push(now); hits.set(k, e);
    if (e.times.length > max) return res.status(429).json({ error: windowMs >= 3600_000 ? 'Daily limit reached from this network. Please contact the clinic.' : 'Too many requests, please wait a minute' });
    next();
  };
}
// forget expired rate-limit entries so memory doesn't grow forever
setInterval(() => { const now = Date.now(); for (const [k, e] of hits) if (!e.times.length || now - e.times[e.times.length - 1] > e.windowMs) hits.delete(k); }, 5 * 60_000).unref();

const dateParam = (v) => {
  if (v === undefined || v === '') return T.today();
  if (!queue.isDate(String(v))) throw new queue.QueueError('Invalid date, use YYYY-MM-DD');
  return String(v);
};

function sanitizeHistory(h) {
  return (Array.isArray(h) ? h : []).filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
    .slice(-12).map((m) => ({ role: m.role, content: m.content.slice(0, 2000) }));
}

// ---------- public / patient API ----------
app.get('/api/config', wrap(() => ({ clinicName: CLINIC_NAME, vapidPublicKey: VAPID_PUBLIC, aiEnabled: ai.aiEnabled(), today: T.today() })));
app.get('/api/doctors', wrap(() => queue.listDoctors()));
app.get('/api/specialties', wrap(() => specialties.list()));
app.get('/api/doctors/:id/state', wrap((req) => queue.publicState(req.params.id, dateParam(req.query.date))));

// today's time slots with tokens left in each (booking is same-day only)
app.get('/api/doctors/:id/slots', wrap((req) => {
  const d = queue.getDoctor(req.params.id);
  const date = T.today();
  const s = queue.sessionInfo(d, date);
  const base = { date, timing: `${d.start_time}-${d.end_time}`, onLeave: queue.onLeave(d), note: d.status_note || '', works: s.works, sessionOver: new Date() > s.end };
  if (!s.works || base.onLeave) return { ...base, slots: [] };
  return { ...base, slots: queue.slotStatus(d.id, date) };
}));

// check-in QR for the reception desk: opens the patient app and checks in today's booking on that phone
app.get('/api/doctors/:id/checkin-qr.svg', async (req, res) => {
  try {
    const d = queue.getDoctor(req.params.id);
    const base = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const svg = await QRCode.toString(`${base}/?checkin=${d.id}`, { type: 'svg', margin: 1, color: { dark: '#08423c', light: '#ffffff' } });
    res.type('image/svg+xml').send(svg);
  } catch (e) { res.status(404).end(); }
});

// ---------- usage counters (anonymous: event name + day only, no IP or patient data) ----------
const UI_EVENTS = new Set(['open_app', 'view_book', 'view_visit', 'book_quick', 'book_form', 'book_fail', 'setup_on', 'checkin_tap', 'auto_checkin', 'qr_checkin', 'cancel', 'help_open', 'lang_switch', 'link_open']);
app.post('/api/ev', express.text({ type: '*/*', limit: '1kb' }), rateLimit(120, 60_000, 'ev'), (req, res) => {
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    if (UI_EVENTS.has(body.e)) db.prepare('INSERT INTO ui_events(day,name,count) VALUES(?,?,1) ON CONFLICT(day,name) DO UPDATE SET count=count+1').run(T.today(), body.e);
  } catch { /* ignore bad input */ }
  res.status(204).end();
});

app.post('/api/book', rateLimit(10, 60_000), rateLimit(40, 24 * 3600_000, 'book-day'), wrap((req) => {
  const b = req.body || {};
  return queue.book({ doctorId: b.doctorId, date: T.today(), slot: b.slot, travelMin: b.travelMin, name: b.name, phone: b.phone, age: b.age, reason: b.reason, source: 'app' });
}));

app.get('/api/tokens/:id', wrap((req) => queue.tokenView(queue.getTokenWithKey(req.params.id, req.query.key))));
app.post('/api/tokens/:id/cancel', wrap((req) => { queue.getTokenWithKey(req.params.id, req.body.key); queue.cancelToken(req.params.id); return { ok: true }; }));
app.post('/api/tokens/:id/checkin', wrap((req) => { queue.getTokenWithKey(req.params.id, req.body.key); return queue.tokenView(queue.checkIn(req.params.id, true)); }));
app.post('/api/tokens/:id/geo-checkin', rateLimit(30, 60_000), wrap((req) => {
  queue.getTokenWithKey(req.params.id, req.body.key);
  return queue.geoCheckIn(req.params.id, req.body.lat, req.body.lng, req.body.accuracy);
}));
app.post('/api/tokens/:id/travel', wrap((req) => { queue.getTokenWithKey(req.params.id, req.body.key); queue.setTravel(req.params.id, req.body.minutes); return { ok: true }; }));
app.post('/api/tokens/:id/push', wrap((req) => { queue.getTokenWithKey(req.params.id, req.body.key); notifier.subscribe(Number(req.params.id), req.body.subscription); return { ok: true }; }));

// Recover a booking on a new phone/browser: phone + token number + date
app.post('/api/find-token', rateLimit(5, 60_000), rateLimit(30, 24 * 3600_000, 'find-day'), wrap((req) => {
  const t = queue.findByPhone(req.body.phone, req.body.number);
  if (!t) throw new queue.QueueError('No booking found with these details', 404);
  return { ...queue.tokenView(t), accessKey: t.access_key };
}));

app.post('/api/assistant', rateLimit(20, 60_000), wrap(async (req) => {
  const myTokens = (Array.isArray(req.body.myTokens) ? req.body.myTokens : []).slice(0, 10);
  return ai.patientChat(sanitizeHistory(req.body.messages), myTokens);
}));

// ---------- doctor API ----------
app.post('/api/doctor/login', rateLimit(8, 60_000), wrap((req) => {
  const d = queue.getDoctor(req.body.doctorId);
  const locked = security.lockedFor(d.id);
  if (locked) throw new queue.QueueError(`Too many wrong PINs. Try again in ${locked} min.`, 429);
  if (!security.verifyPin(String(req.body.pin || '').slice(0, 20), d.pin)) {
    security.loginFailed(d.id);
    security.audit(req, 'login_failed', { doctorId: d.id });
    throw new queue.QueueError('Wrong PIN', 401);
  }
  security.loginOk(d.id);
  security.audit(req, 'login', { doctorId: d.id });
  return { session: signSession(d.id), doctor: queue.publicDoctor(d) };
}));

const doc = express.Router();
doc.use(doctorAuth);
doc.get('/me', wrap((req) => queue.publicDoctor(queue.getDoctor(req.doctorId))));
doc.get('/queue', wrap((req) => {
  const date = dateParam(req.query.date);
  const { etas, all, avg, finishText } = queue.computeEtas(req.doctorId, date);
  return { date, avg, finishText, state: queue.publicState(req.doctorId, date), tokens: all.map((t) => ({ ...t, access_key: undefined, eta: etas[t.id] || null })) };
}));
// `expect` = id of the patient the dashboard shows inside (0 = nobody). Stops double clicks / two screens
// from finishing a patient who was never seen.
doc.post('/next', wrap((req) => { queue.assertCurrent(req.doctorId, req.body.expect); return { serving: queue.callNext(req.doctorId) }; }));
doc.post('/done', wrap((req) => { queue.assertCurrent(req.doctorId, req.body.expect); queue.completeCurrent(req.doctorId); return { ok: true }; }));
doc.post('/skip', wrap((req) => { queue.assertCurrent(req.doctorId, req.body.expect); return { serving: queue.skipCurrent(req.doctorId) }; }));
doc.post('/recall/:tokenId', wrap((req) => { queue.recall(req.doctorId, req.params.tokenId); return { ok: true }; }));
doc.post('/cancel/:tokenId', wrap((req) => { queue.cancelToken(req.params.tokenId, req.doctorId); return { ok: true }; }));
doc.post('/arrived/:tokenId', wrap((req) => {
  const t = queue.getToken(req.params.tokenId);
  if (t.doctor_id !== req.doctorId) throw new queue.QueueError('Not your patient', 403);
  queue.checkIn(t.id, req.body.on !== false); return { ok: true };
}));
doc.post('/note/:tokenId', wrap((req) => { queue.addNote(req.doctorId, req.params.tokenId, req.body.notes); return { ok: true }; }));
doc.post('/status', wrap((req) => { queue.setStatus(req.doctorId, req.body.status, req.body.note, req.body.minutes); return { ok: true }; }));
doc.post('/pause/extend', wrap((req) => { queue.extendPause(req.doctorId, Number(req.body.minutes) || 10); return { ok: true }; }));
doc.post('/leave', wrap(async (req) => {
  const cancelled = queue.setLeave(req.doctorId, Boolean(req.body.on), req.body.note);
  for (const t of cancelled) notifier.send(queue.getToken(t.id), 'leave', null);
  return { ok: true, cancelled: cancelled.length };
}));
doc.post('/walkin', wrap((req) => queue.book({ doctorId: req.doctorId, name: req.body.name, phone: req.body.phone, age: req.body.age, reason: req.body.reason, source: 'walkin' })));
doc.put('/settings', wrap((req) => queue.updateDoctor(req.doctorId, req.body || {})));
doc.get('/stats', wrap((req) => queue.stats(req.doctorId, Math.min(60, Number(req.query.days) || 7))));
doc.get('/usage', wrap((req) => {
  const since = T.addDays(T.today(), -13);
  const rows = db.prepare('SELECT name, SUM(count) c FROM ui_events WHERE day >= ? GROUP BY name').all(since);
  const m = Object.fromEntries(rows.map((r) => [r.name, r.c]));
  const booked = (m.book_quick || 0) + (m.book_form || 0);
  const checkins = (m.checkin_tap || 0) + (m.auto_checkin || 0) + (m.qr_checkin || 0);
  return {
    counts: m,
    bookingSuccess: m.view_book ? Math.round((booked / m.view_book) * 100) : null,          // % of booking screens that ended in a booking
    oneTapShare: booked ? Math.round(((m.book_quick || 0) / booked) * 100) : null,            // % of bookings done with one tap
    alertsOn: m.view_visit ? Math.round(((m.setup_on || 0) / Math.max(1, booked)) * 100) : null,
    autoCheckinShare: checkins ? Math.round((((m.auto_checkin || 0) + (m.qr_checkin || 0)) / checkins) * 100) : null,
  };
}));
doc.get('/history', wrap((req) => queue.patientHistory(req.doctorId, req.query.phone)));
doc.get('/notifications', wrap((req) => db.prepare(`SELECT n.type, n.channel, n.message, n.ok, n.created_at, t.number, t.patient_name
  FROM notifications n JOIN tokens t ON t.id = n.token_id WHERE t.doctor_id = ? ORDER BY n.id DESC LIMIT 20`).all(req.doctorId)));
doc.post('/assistant', wrap((req) => ai.doctorChat(req.doctorId, sanitizeHistory(req.body.messages))));
app.use('/api/doctor', doc);

// ---------- WhatsApp bot (called by n8n) ----------
// n8n: WhatsApp Trigger -> HTTP Request POST here (header x-api-key) -> WhatsApp "Send message" with {{$json.to}} / {{$json.reply}}
app.post('/api/integrations/whatsapp', rateLimit(300, 60_000), wrap(async (req) => {
  const KEY = INTEGRATION_KEY;
  if (KEY.length < 24) throw new queue.QueueError('Set INTEGRATION_KEY (24+ characters) in .env to enable the WhatsApp bot', 503);
  const given = String(req.headers['x-api-key'] || req.query.key || '');
  if (given.length !== KEY.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(KEY))) throw new queue.QueueError('Forbidden', 403);
  const msg = whatsapp.extract(req.body);
  if (!msg || !msg.phone) return { reply: null };          // status updates: nothing to send
  return whatsapp.handle(msg);
}));

// ---------- admin (add doctors) ----------
app.post('/api/admin/doctors', rateLimit(5, 60_000), wrap((req) => {
  const given = String(req.headers['x-admin-pin'] || '');
  if (ADMIN_PIN.length < 8 || given.length !== ADMIN_PIN.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(ADMIN_PIN))) throw new queue.QueueError('Forbidden', 403);
  security.audit(req, 'admin_add_doctor', { name: req.body && req.body.name });
  return queue.createDoctor(req.body || {});
}));

// ---------- realtime ----------
io.on('connection', (socket) => {
  socket.on('watch_doctor', (doctorId) => {
    try { const s = queue.publicState(doctorId); socket.join(`doctor:${s.doctor.id}`); socket.emit('state', s); } catch { /* ignore */ }
  });
  socket.on('watch_token', ({ id, key } = {}) => {
    try { const t = queue.getTokenWithKey(id, key); socket.join(`token:${t.id}`); socket.emit('token', queue.tokenView(t)); } catch { /* ignore */ }
  });
});

async function broadcast(doctorId, date = T.today()) {
  try {
    if (date === T.today()) io.to(`doctor:${doctorId}`).emit('state', queue.publicState(doctorId));
    // push fresh ETA to every patient watching a token of this doctor/date (queue computed once, not per patient)
    const watched = queue.tokensFor(doctorId, date).filter((t) => io.sockets.adapter.rooms.get(`token:${t.id}`));
    if (watched.length) {
      const ctx = queue.viewContext(doctorId, date);
      for (const t of watched) io.to(`token:${t.id}`).emit('token', queue.tokenView(t, ctx));
    }
    notifier.check(doctorId, date);
  } catch (e) { console.error('broadcast', e); }
}
const pendingBroadcast = new Set();
queue.events.on('changed', (doctorId, date) => {
  const k = `${doctorId}|${date}`;
  if (pendingBroadcast.has(k)) return;              // already scheduled for this tick
  pendingBroadcast.add(k);
  setImmediate(() => { pendingBroadcast.delete(k); broadcast(Number(doctorId), date); });
});
// grace-window moves / missed turns: tell the patient (after ETAs are recomputed)
queue.events.on('notice', (tokenId, type, extra) => {
  try {
    // runs synchronously, before the broadcast/alert check, so the late-move message carries the new time
    // and no separate "new time" alert goes out for the same change
    const t = queue.getToken(tokenId);
    const { etas } = queue.computeEtas(t.doctor_id, t.date);
    const e = etas[t.id] || null;
    if (e) db.prepare('UPDATE tokens SET notified_eta=? WHERE id=?').run(e.eta, t.id);
    notifier.send(queue.getToken(t.id), type, e, extra);
  } catch (err) { console.error('notice', err); }
});

// time moves even when nobody clicks: refresh ETAs + alerts every minute
setInterval(() => { for (const d of queue.listDoctors()) broadcast(d.id); }, 60_000);

// ---------- data retention (privacy) ----------
// Patient names/phones/reasons/notes are removed after RETENTION_DAYS (stats stay). Short-lived data is
// cleaned much sooner. Runs at start and every 6 hours.
const RETENTION_DAYS = Math.max(7, Number(process.env.RETENTION_DAYS || 180));
function retention() {
  try {
    const cutoff = T.addDays(T.today(), -RETENTION_DAYS);
    const r = db.prepare(`UPDATE tokens SET patient_name='(removed)', phone='', reason='', notes='', age=NULL,
        access_key=lower(hex(randomblob(12))) WHERE date < ? AND patient_name != '(removed)'`).run(cutoff);
    db.prepare(`DELETE FROM push_subs WHERE token_id IN (SELECT id FROM tokens WHERE date < ?)`).run(T.addDays(T.today(), -1));
    db.prepare(`DELETE FROM notifications WHERE created_at < datetime('now','localtime','-90 days')`).run();
    db.prepare(`DELETE FROM wa_sessions WHERE updated_at < ?`).run(Date.now() - 24 * 3600_000);
    db.prepare(`DELETE FROM audit_log WHERE at < datetime('now','localtime','-365 days')`).run();
    if (r.changes) console.log(`Retention: anonymised ${r.changes} old tokens (older than ${RETENTION_DAYS} days)`);
  } catch (e) { console.error('retention', e); }
}
retention();
setInterval(retention, 6 * 3600_000).unref();

function shutdown() { server.close(); try { db.close(); } catch { /* already closed */ } process.exit(0); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

server.listen(PORT, () => {
  console.log(`${CLINIC_NAME} token system on http://localhost:${PORT}`);
  console.log(`  Patient app:  /            Doctor dashboard: /doctor.html            TV display: /display.html?doctor=1`);
  console.log(`  AI assistant: ${ai.aiEnabled() ? 'ON (' + (process.env.AI_MODEL || 'gpt-4o-mini') + ')' : 'fallback mode (set AI_API_KEY)'}`);
});
