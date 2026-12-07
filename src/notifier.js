// Sends "new visiting time" (delay / early), "turn coming soon", "your turn" and "doctor on leave" alerts.
// Channels now: in-app (Socket.io) + Web Push (works even when the app is closed on Android / installed PWA on iOS).
// Later: set NOTIFY_WEBHOOK_URL to an n8n webhook and route the same payload to WhatsApp / Telegram.
const webpush = require('web-push');
const { db, getSetting, setSetting } = require('./db');
const queue = require('./queue');
const T = require('./time');

let io = null;
const WEBHOOK = process.env.NOTIFY_WEBHOOK_URL || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');

function initPush() {
  let pub = process.env.VAPID_PUBLIC_KEY || getSetting('vapid_public');
  let priv = process.env.VAPID_PRIVATE_KEY || getSetting('vapid_private');
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey; priv = keys.privateKey;
    setSetting('vapid_public', pub); setSetting('vapid_private', priv);
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@example.com', pub, priv);
  return pub;
}

function init(socketIo) { io = socketIo; return initPush(); }

function log(tokenId, type, channel, message, ok = 1) {
  db.prepare('INSERT INTO notifications(token_id,type,channel,message,ok) VALUES(?,?,?,?,?)').run(tokenId, type, channel, message, ok ? 1 : 0);
}

function buildMessage(type, t, e, d, extra = {}) {
  if (type === 'your_turn') {
    return { title: `Token #${t.number} – aapki baari aa gayi!`, body: `Please ${d.name} ke cabin mein jaayein.` };
  }
  if (type === 'late_moved') {
    return { title: `Token #${t.number} – aap clinic mein nahi the`, body: `Aapki baari aayi par aap check-in nahi the, isliye aapko ${extra.shift} patients baad rakha gaya hai${e ? ` – naya time approx ${e.etaText}` : ''}. Pahunchte hi app mein "Main pahunch gaya" dabayein ya reception pe batayein. (Grace ${extra.bumps}/${d.grace_max})` };
  }
  if (type === 'missed') {
    return { title: `Token #${t.number} skip ho gaya`, body: `Aap time par nahi pahunche, isliye token skip ho gaya. Clinic pahunchkar reception pe batayein – doctor aapko phir se bula sakte hain.` };
  }
  if (type === 'leave_now') {
    return { title: `Ghar se nikalne ka time – Token #${t.number}`, body: `Aapka visiting time approx ${e.etaText} hai. Clinic ~${t.travel_min} min door hai, kripya abhi niklein taaki ${d.buffer_min} min pehle pahunch jaayein.` };
  }
  if (type === 'leave') {
    return { title: `${d.name} aaj leave par hain`, body: `Token #${t.number} cancel ho gaya hai${d.status_note ? ' (' + d.status_note + ')' : ''}. Kal app check karke naya token le lijiye. Asuvidha ke liye khed hai.` };
  }
  const reachAt = e ? new Date(new Date(e.eta).getTime() - d.buffer_min * 60000) : null;
  const reachText = reachAt ? (reachAt <= new Date() ? 'abhi clinic ke liye nikal jaayein' : `kripya ${T.fmtTime(reachAt)} tak pahunchein`) : '';
  if (type === 'time_changed') {
    const why = d.status === 'paused' ? (d.status_note ? `${d.status_note} ki wajah se` : 'break ki wajah se')
      : extra.notStarted ? 'clinic pahunchne mein' : 'consultations lambe chalne ki wajah se';
    if (extra.later) {
      return { title: `Naya visiting time: ${e.etaText}`, body: `${d.name} ko ${why} der ho rahi hai. Token #${t.number}: aapka naya time approx ${e.etaText} hai (pehle ${extra.oldText}), ${reachText}.` };
    }
    return { title: `Time pehle ho gaya: ${e.etaText}`, body: `${d.name} jaldi free ho gaye / queue aage badh gayi. Token #${t.number}: aapka naya time approx ${e.etaText} hai (pehle ${extra.oldText}), ${reachText}.` };
  }
  if (e.ahead === 0) return { title: `Token #${t.number} – aap agle hain`, body: `${d.name}: aapka number agla hai. Kripya cabin ke paas aa jaayein.` };
  const when = e.waitMin <= 1 ? 'kuch hi minute mein' : `lagbhag ${e.waitMin} min mein (approx ${e.etaText})`;
  return {
    title: `Token #${t.number} – aapki baari aane wali hai`,
    body: `${d.name}: aapki baari ${when}. ${e.ahead} patient aage hain. Kripya clinic pahunch jaayein.`,
  };
}

// Record + show the alert immediately (synchronous), then deliver push / webhook in the background.
// Returns the background delivery promise; callers never need to wait for slow networks.
// safety net against message storms (bugs, flapping delays): at most MAX_ALERTS per token per day.
// "your turn" and "doctor on leave" always go out.
const MAX_ALERTS = Number(process.env.MAX_ALERTS_PER_TOKEN || 12);
function send(t, type, e, extra = {}) {
  if (!['your_turn', 'leave'].includes(type)) {
    const sent = db.prepare(`SELECT COUNT(*) c FROM notifications WHERE token_id=? AND channel='app'`).get(t.id).c;
    if (sent >= MAX_ALERTS) { log(t.id, type, 'suppressed', 'alert limit reached', 0); return Promise.resolve(); }
  }
  const d = queue.getDoctor(t.doctor_id);
  const msg = buildMessage(type, t, e, d, extra);
  const payload = { type, tokenId: t.id, number: t.number, doctor: d.name, ...msg, eta: e ? e.eta : null, waitMin: e ? e.waitMin : 0 };

  // 1) in-app, live
  if (io) io.to(`token:${t.id}`).emit('alert', payload);
  log(t.id, type, 'app', msg.body);
  return deliver(t, type, msg, payload).catch((err) => console.error('deliver', err));
}

async function deliver(t, type, msg, payload) {
  // 2) web push to every device this patient subscribed from
  const subs = db.prepare('SELECT * FROM push_subs WHERE token_id = ?').all(t.id);
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification(JSON.parse(s.sub_json), JSON.stringify({ ...payload, url: `/?token=${t.id}` }), { timeout: 8000, TTL: 3600 });
      log(t.id, type, 'push', msg.body);
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id=?').run(s.id);
      log(t.id, type, 'push', String(err.message || err), 0);
    }
  }));

  // 3) optional webhook (n8n -> WhatsApp / Telegram / SMS)
  if (WEBHOOK) {
    try {
      const res = await fetch(WEBHOOK, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          ...payload, phone: t.phone, patientName: t.patient_name, date: t.date,
          to: t.phone ? `91${t.phone}` : null,                       // WhatsApp format (country code + number)
          whatsappText: `*${msg.title}*\n${msg.body}${PUBLIC_URL ? `\n\nLive: ${PUBLIC_URL}/?t=${t.id}.${t.access_key}` : ''}`,
        }),
      });
      log(t.id, type, 'webhook', res.ok ? msg.body : `HTTP ${res.status}`, res.ok ? 1 : 0);
    } catch (err) { log(t.id, type, 'webhook', String(err.message || err), 0); }
  }
}

// Atomically claim a notification: only the caller whose UPDATE actually changed the row may send.
// This makes duplicate alerts impossible even if checks overlap.
const claim = (sql, ...args) => db.prepare(sql).run(...args).changes === 1;

// Called after every queue change and every minute.
// Called after every queue change and every minute. Fully synchronous (no awaits), so two checks can never
// interleave; network delivery happens in the background inside send().
function check(doctorId, date = T.today()) {
  if (date !== T.today()) return;
  const d = queue.getDoctor(doctorId);
  const { etas, serving, waiting, all } = queue.computeEtas(d.id, date);
  const notStarted = !serving && !all.some((x) => x.status === 'done') && new Date() > queue.sessionInfo(d, date).start;

  if (serving && claim('UPDATE tokens SET notified_turn=1, notified_soon=1 WHERE id=? AND notified_turn=0', serving.id)) {
    send(serving, 'your_turn', null);
  }

  // 1) Visiting time changed (doctor late, emergency, important work, faster queue):
  //    tell the patient their new time once it moves by >= delay_notify_min from the last time we told them.
  const threshold = Math.max(3, Number(d.delay_notify_min) || 10);
  const earlyThreshold = Math.max(threshold * 2, 15);
  for (const t of waiting) {
    const e = etas[t.id];
    if (!e) continue;
    const told = t.notified_eta || t.est_time;
    if (!told) { db.prepare('UPDATE tokens SET notified_eta=? WHERE id=? AND notified_eta IS NULL').run(e.eta, t.id); continue; }
    if (t.arrived_at) continue;                      // already at the clinic: no need for new-time messages
    const diff = T.minutesBetween(new Date(told), new Date(e.eta));
    // later: always tell (most important for those near the front during an emergency).
    // earlier: only bigger jumps and not for the next few, to avoid back-and-forth noise.
    const later = diff >= threshold;
    const earlier = diff <= -earlyThreshold && !t.notified_soon && e.ahead > Number(d.alert_ahead || 0);
    if (!later && !earlier) continue;
    // compare-and-set on the value we read: if another check already updated it, skip
    const ok = claim(`UPDATE tokens SET notified_eta=?,
        notified_leave = CASE WHEN ? THEN 0 ELSE notified_leave END,
        notified_soon  = CASE WHEN ? THEN 0 ELSE notified_soon END
      WHERE id=? AND notified_eta IS ?`, e.eta, later ? 1 : 0, later ? 1 : 0, t.id, t.notified_eta ?? null);
    if (ok) send(t, 'time_changed', e, { later, oldText: T.fmtTime(new Date(told)), diffMin: Math.round(diff), notStarted });
  }

  // re-read flags changed above before the next passes
  const fresh = new Map(queue.tokensFor(d.id, date).map((t) => [t.id, t]));

  // 2) "Leave home now" – patients who told us how far they live, not yet at the clinic
  for (const w of waiting) {
    const t = fresh.get(w.id); const e = etas[w.id];
    if (!t || !e || !t.travel_min || t.notified_leave || t.arrived_at) continue;
    const leaveAt = new Date(e.eta).getTime() - (t.travel_min + (Number(d.buffer_min) || 0)) * 60000;
    if (Date.now() >= leaveAt - 60000 && claim('UPDATE tokens SET notified_leave=1 WHERE id=? AND notified_leave=0', t.id)) send(t, 'leave_now', e);
  }

  // 3) "Turn coming soon" – only while the doctor is actually seeing patients
  if (d.status !== 'available') return;
  for (const w of waiting) {
    const t = fresh.get(w.id); const e = etas[w.id];
    if (!t || !e || t.notified_soon) continue;
    // Alert when only N patients are ahead, OR ETA is within the buffer window
    if ((e.ahead <= d.alert_ahead || e.waitMin <= d.buffer_min)
      && claim('UPDATE tokens SET notified_soon=1, notified_eta=? WHERE id=? AND notified_soon=0', e.eta, t.id)) send(t, 'turn_soon', e);
  }
}

function subscribe(tokenId, sub) {
  if (!sub || !sub.endpoint) throw new queue.QueueError('Invalid subscription');
  db.prepare('INSERT OR IGNORE INTO push_subs(token_id, endpoint, sub_json) VALUES(?,?,?)').run(tokenId, sub.endpoint, JSON.stringify(sub));
}

module.exports = { init, check, subscribe, send };
