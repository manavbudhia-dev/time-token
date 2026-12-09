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
  if (type === 'enroute_hold') {
    return { title: `Token #${t.number} – aapki jagah safe hai`, body: `Aap raste mein hain, isliye aapki baari ${extra.shift} patients aage kar di hai${e ? ` – naya time approx ${e.etaText}` : ''}. Aaraam se aayein, pahunchte hi check-in karein.` };
  }
  if (type === 'missed') {
    return { title: `Token #${t.number} skip ho gaya`, body: `Aap time par nahi pahunche, isliye token skip ho gaya. Clinic pahunchkar reception pe batayein – doctor aapko phir se bula sakte hain.` };
  }
  if (type === 'leave_now') {
    return { title: `Ghar se nikalne ka time – Token #${t.number}`, body: `Queue chal rahi hai: aapse pehle ${e.ahead} patient hain, visiting time approx ${e.etaText}. Clinic ~${t.travel_min} min door hai – abhi niklein. Pahunchkar check-in karein.` };
  }
  if (type === 'leave') {
    return { title: `${d.name} aaj leave par hain`, body: `Token #${t.number} cancel ho gaya hai${d.status_note ? ' (' + d.status_note + ')' : ''}. Kal app check karke naya token le lijiye. Asuvidha ke liye khed hai.` };
  }
  const reachAt = e ? new Date(new Date(e.eta).getTime() - d.buffer_min * 60000) : null;
  const reachText = reachAt ? (reachAt <= new Date() ? 'abhi clinic ke liye nikal jaayein' : `kripya ${T.fmtTime(reachAt)} tak pahunchein`) : '';
  if (type === 'time_changed') {
    const why = d.status === 'paused' ? (d.status_note ? `${d.status_note} ki wajah se` : 'break ki wajah se')
      : extra.notStarted ? 'clinic pahunchne mein' : 'consultations lambe chalne ki wajah se';
    if (extra.later && extra.enRoute) {
      // already told to leave home: don't make them rush or turn back – their place is protected
      return { title: `Doctor thoda busy hain – aapki jagah safe hai`, body: `${d.name} ko ${why} der ho rahi hai. Token #${t.number}: naya time approx ${e.etaText} (pehle ${extra.oldText}). Agar nikal chuke hain to aaraam se aayein aur pahunchkar check-in karein – aapki baari nahi jaayegi.` };
    }
    if (extra.later) {
      return { title: `Naya visiting time: ${e.etaText}`, body: `${d.name} ko ${why} der ho rahi hai. Token #${t.number}: aapka naya time approx ${e.etaText} hai (pehle ${extra.oldText}). Abhi ghar se na niklein – sahi samay pe hum batayenge.` };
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
      // urgency "high" asks the phone to deliver right away, even in battery-saving (Doze) mode
      await webpush.sendNotification(JSON.parse(s.sub_json), JSON.stringify({ ...payload, url: `/?token=${t.id}` }), { timeout: 8000, TTL: 3600, urgency: 'high' });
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

// ---------- "live" lock-screen notification ----------
// One notification per token (fixed tag) that is silently replaced as the visiting time / queue changes,
// so the lock screen always shows the current state, even with the app closed.
const LIVE_GAP_MS = 2 * 60_000;      // at most one silent update every 2 min (more often near the turn)
const LIVE_WINDOW_MIN = 120;         // start the live card when the visit is within 2 hours
const fmtWait = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`);

function liveState(d, t, e) {
  if (t.status === 'serving') return { title: `Token #${t.number} – your turn now`, body: `Please go to ${d.name}'s cabin.`, final: true };
  if (t.status === 'done') return { title: `Token #${t.number} – visit complete`, body: 'Thank you. Get well soon!', final: true };
  if (t.status === 'cancelled') return { title: `Token #${t.number} – cancelled`, body: 'This booking is no longer active.', final: true };
  if (t.status === 'skipped') return { title: `Token #${t.number} – turn missed`, body: 'Please tell the reception when you reach.', final: true };
  if (!e) return null;
  const arriveBy = new Date(new Date(e.eta).getTime() - (Number(d.buffer_min) || 0) * 60000);
  const lp = t.travel_min ? queue.leavePlan(d, t, e) : null;
  const where = t.arrived_at ? '✅ Checked in'
    : t.notified_leave ? 'On the way – check in when you reach'
    : lp && lp.hold ? "Don't leave yet – we'll tell you when"
    : lp ? `Leave home by ${T.fmtTime(lp.leaveAt)}` : `Reach by ${T.fmtTime(arriveBy)}`;
  const pause = d.status === 'paused' ? `⏸ ${d.status_note || 'Doctor away'} – times adjusted. ` : '';
  return {
    title: `Token #${t.number} · Visit ~${e.etaText}`,
    body: `${pause}${e.ahead} ahead · ${fmtWait(e.waitMin)} wait · ${where}`,
    final: false,
  };
}

function pushLive(t, st, d) {
  const subs = db.prepare('SELECT * FROM push_subs WHERE token_id = ?').all(t.id);
  const payload = {
    live: true, type: 'live', tokenId: t.id, number: t.number, title: st.title, body: st.body, final: st.final,
    arrived: Boolean(t.arrived_at), key: t.access_key, url: `/?token=${t.id}`, doctor: d.name,
  };
  return Promise.all(subs.map((s) => webpush.sendNotification(JSON.parse(s.sub_json), JSON.stringify(payload), {
    timeout: 8000, TTL: 900, urgency: st.final ? 'high' : 'normal',
    topic: `live${t.id}`,                        // an undelivered older live update is replaced, not queued
  }).catch((err) => {
    if (err.statusCode === 404 || err.statusCode === 410) db.prepare('DELETE FROM push_subs WHERE id=?').run(s.id);
  })));
}

function liveUpdates(d, date, etas) {
  const ids = new Set(db.prepare('SELECT DISTINCT p.token_id id FROM push_subs p JOIN tokens t ON t.id=p.token_id WHERE t.doctor_id=? AND t.date=?').all(d.id, date).map((r) => r.id));
  if (!ids.size) return;
  for (const t of queue.tokensFor(d.id, date)) {
    if (!ids.has(t.id)) continue;
    const e = etas[t.id];
    if (t.status === 'waiting' && (!e || e.waitMin > LIVE_WINDOW_MIN) && !t.live_sig) continue;   // too early to start
    if (t.status !== 'waiting' && t.status !== 'serving' && !t.live_sig) continue;               // never had a live card
    // closed cards stay closed (a recalled patient, back to "waiting", gets a fresh card; "your turn" can still become "complete")
    if (t.live_sig && t.live_sig.startsWith('final:') && !t.live_sig.startsWith('final:serving') && t.status !== 'waiting') continue;
    const st = liveState(d, t, e);
    if (!st) continue;
    const sig = `${st.final ? `final:${t.status}:` : ''}${st.title}|${st.body}`;
    if (sig === t.live_sig) continue;
    const near = e && e.ahead <= Number(d.alert_ahead || 0) + 1;
    if (!st.final && !near && t.live_at && Date.now() - t.live_at < LIVE_GAP_MS) continue;       // throttle
    if (claim('UPDATE tokens SET live_sig=?, live_at=? WHERE id=? AND live_sig IS ?', sig, Date.now(), t.id, t.live_sig ?? null)) {
      pushLive(t, st, d).catch(() => {});
    }
  }
}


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
  const flow = queue.flowState(d);
  const ctx = { flow, rate: queue.interruptionRate(d), avg: queue.avgConsultMin(d.id).avg };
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
    // earlier times are only announced once the queue is really moving again (avoids "come now" → "wait again")
    const earlier = flow.confirmed && diff <= -earlyThreshold && !t.notified_soon && e.ahead > Number(d.alert_ahead || 0);
    if (!later && !earlier) continue;
    // compare-and-set on the value we read: if another check already updated it, skip
    // Once a patient has been told to leave home we never tell them to leave again (they're on the way);
    // "turn soon" re-arms only for patients who are not travelling.
    const ok = claim(`UPDATE tokens SET notified_eta=?,
        notified_soon  = CASE WHEN ? AND notified_leave = 0 THEN 0 ELSE notified_soon END
      WHERE id=? AND notified_eta IS ?`, e.eta, later ? 1 : 0, t.id, t.notified_eta ?? null);
    if (ok) send(t, 'time_changed', e, { later, oldText: T.fmtTime(new Date(told)), diffMin: Math.round(diff), notStarted, enRoute: Boolean(t.notified_leave) });
  }

  // live lock-screen card (silent updates)
  liveUpdates(d, date, etas);

  // re-read flags changed above before the next passes
  const fresh = new Map(queue.tokensFor(d.id, date).map((t) => [t.id, t]));

  // 2) "Leave home now" – patients who told us how far they live, not yet at the clinic
  //    Synced with real exits: held while the doctor is paused / just resumed, and until few enough
  //    patients are ahead (see queue.leavePlan).
  for (const w of waiting) {
    const t = fresh.get(w.id); const e = etas[w.id];
    if (!t || !e || !t.travel_min || t.notified_leave || t.arrived_at) continue;
    const lp = queue.leavePlan(d, t, e, ctx);
    if (!lp || lp.hold) continue;
    const timeToGo = Date.now() >= lp.leaveAt.getTime() - 60000;
    const queueClose = e.ahead <= lp.aheadGate;
    if (timeToGo && queueClose && claim('UPDATE tokens SET notified_leave=1, notified_soon=1, notified_eta=?, leave_sent_at=? WHERE id=? AND notified_leave=0', e.eta, Date.now(), t.id)) send(t, 'leave_now', e);   // "leave now" already says the turn is near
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
