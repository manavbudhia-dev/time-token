// Queue engine: booking, token flow, average consult time, ETA with breaks.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { db } = require('./db');
const T = require('./time');
const specialties = require('./specialties');
const security = require('./security');

const events = new EventEmitter(); // emits 'changed' (doctorId, date)
const BOOK_DAYS_AHEAD = 0; // same-day booking only

// Indian mobile normaliser: "+91 98765-43210" / "098765 43210" -> "9876543210"
function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d;
}

class QueueError extends Error {
  constructor(msg, code = 400) { super(msg); this.code = code; }
}

// ---------- doctors ----------
function getDoctor(id) {
  let d = db.prepare('SELECT * FROM doctors WHERE id = ?').get(Number(id));
  if (!d) throw new QueueError('Doctor not found', 404);
  // a new day starts fresh: yesterday's leave / pause does not carry over
  const today = T.today();
  if (['off', 'paused'].includes(d.status) && d.leave_date !== today) {   // leave_date = day the status was set
    db.prepare(`UPDATE doctors SET status='available', status_note='', pause_until=NULL WHERE id=?`).run(d.id);
    d = db.prepare('SELECT * FROM doctors WHERE id = ?').get(d.id);
  }
  return d;
}
const onLeave = (d) => d.status === 'off' && d.leave_date === T.today();
function listDoctors() {
  return db.prepare('SELECT * FROM doctors ORDER BY id').all().map(publicDoctor);
}
function publicDoctor(d) {
  const { pin, session_version, ...rest } = d;   // never send the PIN hash or session version to clients
  const pu = d.status === 'paused' && d.pause_until ? new Date(d.pause_until) : null;
  return {
    ...rest,
    on_leave: onLeave(d),
    specialty_info: specialties.specialtyInfo(d),
    pause: d.status === 'paused' ? {
      note: d.status_note || '',
      untilText: pu ? T.fmtTime(pu) : null,
      minsLeft: pu ? Math.round(T.minutesBetween(new Date(), pu)) : null,  // negative = doctor is overdue
    } : null,
  };
}

const EDITABLE = ['name', 'specialty', 'start_time', 'end_time', 'break_start', 'break_end', 'work_days',
  'clinic_type', 'visit_instructions', 'clinic_lat', 'clinic_lng', 'geofence_m', 'avg_default_min', 'slot_min', 'delay_notify_min', 'smart_call', 'grace_shift', 'grace_max', 'buffer_min', 'alert_ahead', 'max_tokens'];
function updateDoctor(id, patch) {
  const d = getDoctor(id);
  patch = { ...patch };
  if (patch.clinic_type !== undefined && !specialties.SPECIALTIES[patch.clinic_type]) throw new QueueError('Unknown clinic type');
  if (patch.visit_instructions !== undefined) patch.visit_instructions = String(patch.visit_instructions || '').slice(0, 600);
  // switching clinic type can also apply that type's recommended timings
  if (patch.clinic_type && patch.apply_defaults) Object.assign(patch, specialties.typeOf(patch.clinic_type).defaults);
  const fields = EDITABLE.filter((k) => patch[k] !== undefined);
  const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  for (const k of fields) {
    if (/_time$|^break_/.test(k) && patch[k] && !isTime(patch[k])) throw new QueueError(`${k} must be a valid time (HH:MM)`);
  }
  // clinic location for auto check-in (both or neither); empty string clears it
  for (const k of ['clinic_lat', 'clinic_lng']) if (patch[k] === '' || patch[k] === null) patch[k] = null;
  if (patch.clinic_lat != null && !(Number(patch.clinic_lat) >= -90 && Number(patch.clinic_lat) <= 90)) throw new QueueError('Clinic latitude is invalid');
  if (patch.clinic_lng != null && !(Number(patch.clinic_lng) >= -180 && Number(patch.clinic_lng) <= 180)) throw new QueueError('Clinic longitude is invalid');
  if (patch.clinic_lat != null) patch.clinic_lat = Math.round(Number(patch.clinic_lat) * 1e6) / 1e6;
  if (patch.clinic_lng != null) patch.clinic_lng = Math.round(Number(patch.clinic_lng) * 1e6) / 1e6;
  const NUM = { avg_default_min: [1, 180], slot_min: [5, 240], delay_notify_min: [3, 120], grace_shift: [1, 20], grace_max: [0, 10], buffer_min: [0, 120], alert_ahead: [0, 50], max_tokens: [0, 1000], smart_call: [0, 1], geofence_m: [50, 1000] };
  for (const [k, [lo, hi]] of Object.entries(NUM)) {
    if (patch[k] === undefined) continue;
    const v = Number(patch[k]);
    if (!Number.isFinite(v) || v < lo || v > hi) throw new QueueError(`${k.replace(/_/g, ' ')} must be between ${lo} and ${hi}`);
    patch[k] = k === 'avg_default_min' ? Math.round(v * 2) / 2 : Math.round(v);
  }
  if (patch.name !== undefined && !String(patch.name).trim()) throw new QueueError('Name is required');
  if (patch.work_days !== undefined) {
    const days = String(patch.work_days).toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
    if (!days.length || days.some((x) => !['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].includes(x))) throw new QueueError('Working days must be like mon,tue,wed,thu,fri,sat');
    patch.work_days = [...new Set(days)].join(',');
  }
  // the resulting schedule must make sense
  const next = { ...d, ...patch };
  if (next.start_time >= next.end_time) throw new QueueError('OPD end must be after OPD start');
  if ((next.clinic_lat == null) !== (next.clinic_lng == null)) throw new QueueError('Set both clinic latitude and longitude (or neither)');
  if (Boolean(next.break_start) !== Boolean(next.break_end)) throw new QueueError('Set both break start and break end (or neither)');
  if (next.break_start && !(next.start_time <= next.break_start && next.break_start < next.break_end && next.break_end <= next.end_time)) throw new QueueError('Break must be inside OPD hours and end after it starts');
  if (patch.pin) {
    const problem = security.pinProblem(patch.pin);
    if (problem) throw new QueueError(problem);
    patch.pin = security.hashPin(patch.pin);
    fields.push('pin');
    // a new PIN logs out every other device (old sessions carry the old version)
    patch.session_version = (Number(d.session_version) || 1) + 1; fields.push('session_version');
    patch.must_change_pin = 0; fields.push('must_change_pin');
  }
  if (!fields.length) return publicDoctor(d);
  const sql = `UPDATE doctors SET ${fields.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...fields.map((k) => patch[k]), d.id);
  events.emit('changed', d.id, T.today());
  return publicDoctor(getDoctor(id));
}
function createDoctor(data) {
  if (!data.name || !data.pin) throw new QueueError('name and pin required');
  const weak = Boolean(security.pinProblem(data.pin));
  if (weak && !data.allowWeakPin) throw new QueueError(security.pinProblem(data.pin));
  const r = db.prepare('INSERT INTO doctors(name, specialty, pin, must_change_pin) VALUES(?,?,?,?)')
    .run(String(data.name).slice(0, 80), String(data.specialty || '').slice(0, 80), security.hashPin(data.pin), weak ? 1 : 0);
  const { pin, allowWeakPin, ...rest } = data;
  return updateDoctor(r.lastInsertRowid, rest);
}

// ---------- average consultation time ----------
function avgConsultMin(doctorId) {
  const d = getDoctor(doctorId);
  const since = T.addDays(T.today(), -14);
  const rows = db.prepare(`SELECT called_at, done_at FROM tokens
    WHERE doctor_id = ? AND status = 'done' AND called_at IS NOT NULL AND done_at IS NOT NULL AND date >= ?
    ORDER BY done_at DESC LIMIT 40`).all(d.id, since);
  let mins = rows.map((r) => T.minutesBetween(T.parseLocal(r.called_at), T.parseLocal(r.done_at)))
    .filter((m) => m >= 0.5 && m <= 120);
  if (mins.length >= 5) {
    // drop outliers: anything > 3x the median
    const sorted = [...mins].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    mins = mins.filter((m) => m <= median * 3);
  }
  const def = Number(d.avg_default_min) || 8;
  const MIN_SAMPLES = 5;
  let avg;
  if (mins.length >= MIN_SAMPLES) avg = mins.reduce((a, b) => a + b, 0) / mins.length;
  else avg = (mins.reduce((a, b) => a + b, 0) + def * (MIN_SAMPLES - mins.length)) / MIN_SAMPLES; // blend with default
  return { avg: Math.round(avg * 10) / 10, samples: mins.length };
}

// ---------- schedule ----------
function sessionInfo(d, date) {
  const start = T.at(date, d.start_time);
  const end = T.at(date, d.end_time);
  const bs = d.break_start && d.break_end ? T.at(date, d.break_start) : null;
  const be = bs ? T.at(date, d.break_end) : null;
  const workMin = T.minutesBetween(start, end) - (bs ? T.minutesBetween(bs, be) : 0);
  const works = d.work_days.split(',').map((s) => s.trim().toLowerCase()).includes(T.dayKey(date));
  return { start, end, bs, be, workMin, works };
}

// ---------- time slots ----------
// The OPD is split into slots (default 30 min). Each slot holds floor(slot length / default minutes per patient)
// tokens, and owns a fixed range of token numbers, so token numbers always follow the time order:
// e.g. 10:00-10:30 -> #1-#3, 10:30-11:00 -> #4-#6 ...
const hhmm = (dt) => `${T.pad(dt.getHours())}:${T.pad(dt.getMinutes())}`;
function slotsFor(d, date) {
  const s = sessionInfo(d, date);
  const len = Math.max(5, Number(d.slot_min) || 30);
  const per = Math.max(1, Number(d.avg_default_min) || 8);
  const out = [];
  let base = 0;
  for (let t = new Date(s.start); t < s.end; t = new Date(t.getTime() + len * 60000)) {
    if (s.bs && t >= s.bs && t < s.be) { t = new Date(s.be.getTime() - len * 60000); continue; } // jump over the break
    let end = new Date(Math.min(t.getTime() + len * 60000, s.end.getTime()));
    if (s.bs && t < s.bs && end > s.bs) end = new Date(s.bs);                                     // clip at break start
    const cap = Math.floor(T.minutesBetween(t, end) / per);
    if (cap < 1) continue;
    out.push({ idx: out.length, start: hhmm(t), end: hhmm(end), startAt: t, endAt: end, cap, base });
    base += cap;
  }
  return out;
}

function capacity(d, date) {
  if (Number(d.max_tokens) > 0) return Number(d.max_tokens);
  return Math.max(1, slotsFor(d, date).reduce((a, x) => a + x.cap, 0));
}

// Availability of every slot for a day (used by the booking screen)
function slotStatus(doctorId, date) {
  const d = getDoctor(doctorId);
  const now = new Date();
  const toks = db.prepare('SELECT number, slot_start, status FROM tokens WHERE doctor_id=? AND date=?').all(d.id, date);
  const used = new Set(toks.map((t) => t.number));
  const active = toks.filter((t) => t.status !== 'cancelled');
  const dayFull = Number(d.max_tokens) > 0 && active.length >= Number(d.max_tokens);
  return slotsFor(d, date).map((x) => {
    const booked = active.filter((t) => t.slot_start === x.start).length;
    let nextNumber = null;
    for (let n = x.base + 1; n <= x.base + x.cap; n++) if (!used.has(n)) { nextNumber = n; break; }
    const past = date === T.today() && now >= x.endAt;
    const left = dayFull ? 0 : Math.max(0, x.cap - booked);
    return {
      start: x.start, end: x.end, label: `${T.fmtTime(x.startAt)} – ${T.fmtTime(x.endAt)}`,
      capacity: x.cap, booked, left, past, available: !past && left > 0,
      nextNumber: nextNumber ?? (Math.max(0, ...toks.map((t) => t.number)) + 1),
    };
  });
}

function slotIndexAt(slots, when) {
  const i = slots.findIndex((x) => when < x.endAt);
  return i === -1 ? Math.max(0, slots.length - 1) : i;
}

// ---------- queue reads ----------
function tokensFor(doctorId, date) {
  return db.prepare('SELECT * FROM tokens WHERE doctor_id = ? AND date = ? ORDER BY queue_order').all(Number(doctorId), date);
}

// ETA for every waiting token. Walks the queue from "now" (or session start), skipping the break.
function computeEtas(doctorId, date = T.today()) {
  const d = getDoctor(doctorId);
  const { avg } = avgConsultMin(d.id);
  const s = sessionInfo(d, date);
  const now = new Date();
  const all = tokensFor(d.id, date);
  const serving = all.find((t) => t.status === 'serving');
  const waiting = all.filter((t) => t.status === 'waiting');

  // Where does the queue start moving from?
  //  - not before OPD start, not before "now" (doctor late = everything slides automatically)
  //  - paused (emergency / important work / running late): not before the doctor's expected return
  //  - someone inside: after their remaining consultation time
  let cursor;
  if (date === T.today()) {
    cursor = now > s.start ? now : s.start;
    if (d.status === 'paused' && d.pause_until) {
      const back = new Date(d.pause_until);
      if (back > cursor) cursor = back;
    }
    if (serving) {
      const elapsed = T.minutesBetween(T.parseLocal(serving.called_at), now);
      const afterServing = new Date(now.getTime() + Math.max(avg - elapsed, 1) * 60000); // at least 1 min left
      if (afterServing > cursor) cursor = afterServing;
    }
  } else {
    cursor = s.start;
  }

  const etas = {};
  waiting.forEach((t, i) => {
    if (t.slot_start) { const slotAt = T.at(date, t.slot_start); if (cursor < slotAt) cursor = slotAt; } // not before the booked slot
    if (s.bs && cursor >= s.bs && cursor < s.be) cursor = new Date(s.be);
    etas[t.id] = {
      ahead: i + (serving ? 1 : 0),          // patients before you, including the one inside
      position: i + 1,
      eta: cursor.toISOString(),
      etaText: T.fmtTime(cursor),
      waitMin: Math.max(0, Math.round(T.minutesBetween(now, cursor))),
      afterHours: cursor > s.end,
    };
    cursor = new Date(cursor.getTime() + avg * 60000);
  });
  return { etas, avg, finishAt: cursor.toISOString(), finishText: T.fmtTime(cursor), serving, waiting, all };
}

function publicState(doctorId, date = T.today()) {
  const d = getDoctor(doctorId);
  const { avg, samples } = avgConsultMin(d.id);
  const { etas, finishText, serving, waiting, all } = computeEtas(d.id, date);
  const counts = all.reduce((acc, t) => { acc[t.status] = (acc[t.status] || 0) + 1; return acc; }, {});
  const lastDone = all.filter((t) => t.status === 'done').sort((a, b) => (a.done_at < b.done_at ? 1 : -1))[0];
  return {
    doctor: publicDoctor(d),
    date,
    current: serving ? { number: serving.number, since: serving.called_at } : null,
    lastDoneNumber: lastDone ? lastDone.number : null,
    nextNumbers: waiting.slice(0, 5).map((t) => t.number),
    avgMin: avg,
    avgSamples: samples,
    counts: { waiting: counts.waiting || 0, done: counts.done || 0, skipped: counts.skipped || 0, cancelled: counts.cancelled || 0, total: all.length },
    finishText,
    capacity: capacity(d, date),
    nextEta: waiting[0] ? etas[waiting[0].id] : null,
    delayMin: waiting[0] ? delayOf(waiting[0], etas[waiting[0].id]) : 0,
    updatedAt: new Date().toISOString(),
  };
}

// minutes the patient's current ETA is behind the time we first gave them (booking time)
function delayOf(t, e) {
  if (!e || !t.est_time) return 0;
  return Math.round(T.minutesBetween(new Date(t.est_time), new Date(e.eta)));
}

// ctx (optional) = { etas, d } precomputed once per broadcast, so N watchers don't recompute the queue N times
function viewContext(doctorId, date) {
  return { etas: computeEtas(doctorId, date).etas, d: getDoctor(doctorId), doctorId: Number(doctorId), date };
}
function tokenView(t, ctx = null) {
  const useCtx = ctx && ctx.doctorId === t.doctor_id && ctx.date === t.date;
  const etas = useCtx ? ctx.etas : computeEtas(t.doctor_id, t.date).etas;
  const d = useCtx ? ctx.d : getDoctor(t.doctor_id);
  const e = etas[t.id] || null;
  const arriveBy = e ? new Date(new Date(e.eta).getTime() - d.buffer_min * 60000) : null;
  return {
    id: t.id, number: t.number, date: t.date, status: t.status,
    patientName: t.patient_name, phone: t.phone, reason: t.reason,
    doctorId: t.doctor_id, doctorName: d.name,
    eta: e, arriveByText: arriveBy ? T.fmtTime(arriveBy) : null, bufferMin: d.buffer_min,
    instructions: specialties.specialtyInfo(d).instructions, clinicType: specialties.specialtyInfo(d).type,
    arrived: Boolean(t.arrived_at), bumps: t.bumps || 0, graceMax: d.grace_max, graceShift: d.grace_shift,
    travelMin: t.travel_min, leaveSent: Boolean(t.notified_leave),
    ...(() => { const lp = e && t.status === 'waiting' ? leavePlan(d, t, e) : null; return { leaveByText: lp ? T.fmtTime(lp.leaveAt) : null, leaveByAt: lp ? lp.leaveAt.toISOString() : null, leaveHold: lp ? lp.hold : null, allowanceMin: lp ? lp.allowance : 0 }; })(),
    bookedEtaText: t.est_time ? T.fmtTime(new Date(t.est_time)) : null,
    originalTimeText: t.est_time ? T.fmtTime(new Date(t.est_time)) : null,
    delayMin: e ? delayOf(t, e) : 0,
    doctorStatus: d.status, onLeave: onLeave(d), pause: publicDoctor(d).pause,
    cancelReason: t.status === 'cancelled' && /leave/i.test(t.notes || '') ? 'leave' : null,
    slot: t.slot_start ? (() => { const x = slotsFor(d, t.date).find((y) => y.start === t.slot_start); return x ? `${T.fmtTime(x.startAt)} – ${T.fmtTime(x.endAt)}` : t.slot_start; })() : null,
  };
}

// ---------- booking ----------
function book({ doctorId, date, name, phone, age, reason, slot, travelMin, source = 'app' }) {
  const d = getDoctor(doctorId);
  date = date || T.today();
  name = String(name || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  reason = String(reason || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 120);
  age = age === '' || age == null ? null : Number(age);
  if (age !== null && !(Number.isInteger(age) && age >= 0 && age <= 120)) throw new QueueError('Age must be a number between 0 and 120');
  phone = normPhone(phone);
  if (!name) throw new QueueError('Patient name is required');
  if ((source !== 'walkin' || phone) && !/^[6-9]\d{9}$/.test(phone)) throw new QueueError('Valid 10-digit mobile number is required');
  if (date !== T.today()) throw new QueueError("Only today's booking is open. Please check again tomorrow.");

  const s = sessionInfo(d, date);
  if (!s.works) throw new QueueError(`${d.name} is not available on this day`);
  if (date === T.today() && new Date() > s.end && source !== 'walkin') throw new QueueError("Today's session is over. Please book for another day.");
  if (onLeave(d)) throw new QueueError(`${d.name} is on leave today${d.status_note ? ' (' + d.status_note + ')' : ''}. Please check tomorrow.`);

  // abuse guard: one phone can hold at most MAX_PER_PHONE active tokens a day (family members included)
  const MAX_PER_PHONE = Number(process.env.MAX_TOKENS_PER_PHONE || 3);
  if (phone && source !== 'walkin') {
    const active = db.prepare(`SELECT COUNT(*) c FROM tokens WHERE date=? AND phone=? AND status IN ('waiting','serving')`).get(date, phone).c;
    if (active >= MAX_PER_PHONE) throw new QueueError(`This phone already has ${active} active tokens today. Please visit the reception.`, 429);
  }
  if (phone && source !== 'walkin') {
    const dup = db.prepare(`SELECT * FROM tokens WHERE doctor_id=? AND date=? AND phone=? AND status IN ('waiting','serving')`).get(d.id, date, phone);
    if (dup) throw new QueueError(`This phone already has token #${dup.number} for that day`, 409);
  }

  const slots = slotsFor(d, date);
  const status = slotStatus(d.id, date);
  let idx;
  if (source === 'walkin') {
    idx = slotIndexAt(slots, new Date());                       // walk-ins join the current slot
  } else {
    if (slot) {
      idx = slots.findIndex((x) => x.start === slot);
      if (idx === -1) throw new QueueError('Please choose a valid time slot');
      if (status[idx].past) throw new QueueError('This time slot is over. Please choose a later slot.');
      if (!status[idx].available) throw new QueueError('This time slot is full. Please choose another slot.', 409);
    } else {
      idx = status.findIndex((x) => x.available);                // AI / API without slot: first free slot
      if (idx === -1) throw new QueueError('All tokens for this day are booked. Please try another day.', 409);
    }
  }
  const x = slots[idx];
  const number = source === 'walkin'
    ? (status[idx] && status[idx].nextNumber) || db.prepare('SELECT COALESCE(MAX(number),0)+1 n FROM tokens WHERE doctor_id=? AND date=?').get(d.id, date).n
    : status[idx].nextNumber;
  // queue order: slot block (idx*1000) + position inside the slot, so the queue follows slot time
  const blockMax = db.prepare('SELECT MAX(queue_order) o FROM tokens WHERE doctor_id=? AND date=? AND queue_order >= ? AND queue_order < ?')
    .get(d.id, date, idx * 1000, (idx + 1) * 1000).o;
  const order = blockMax != null ? Math.floor(blockMax) + 1 : idx * 1000 + 1;
  const key = crypto.randomBytes(12).toString('hex');
  const r = db.prepare(`INSERT INTO tokens(doctor_id,date,number,queue_order,patient_name,phone,age,reason,source,access_key,slot_start)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(d.id, date, number, order, name, phone, age ? Number(age) : null, reason || '', source, key, x ? x.start : null);
  const id = Number(r.lastInsertRowid);
  const { etas } = computeEtas(d.id, date);
  if (etas[id]) db.prepare('UPDATE tokens SET est_time=?, notified_eta=? WHERE id=?').run(etas[id].eta, etas[id].eta, id);
  if (Number(travelMin) > 0) db.prepare('UPDATE tokens SET travel_min=? WHERE id=?').run(Math.min(240, Math.round(Number(travelMin))), id);
  if (source === 'walkin') db.prepare('UPDATE tokens SET arrived_at=? WHERE id=?').run(T.nowLocalSql(), id); // walk-ins are already here
  events.emit('changed', d.id, date);
  const t = getToken(id);
  return { ...tokenView(t), accessKey: key };
}

function getToken(id) {
  const t = db.prepare('SELECT * FROM tokens WHERE id = ?').get(Number(id));
  if (!t) throw new QueueError('Token not found', 404);
  return t;
}
function getTokenWithKey(id, key) {
  const t = getToken(id);
  if (!key || t.access_key !== key) throw new QueueError('Invalid token key', 403);
  return t;
}
function findByPhone(phone, number) {
  phone = normPhone(phone);
  return db.prepare(`SELECT * FROM tokens WHERE phone = ? AND number = ? AND date = ?`).get(phone, Number(number), T.today());
}

// ---------- doctor actions (today's queue) ----------
// Optimistic concurrency for doctor actions: the dashboard sends the token it believes is inside.
// If another click / screen already changed it, refuse instead of silently finishing the wrong patient.
function assertCurrent(doctorId, expect) {
  if (expect === undefined) return;
  const cur = db.prepare(`SELECT id FROM tokens WHERE doctor_id=? AND date=? AND status='serving'`).get(Number(doctorId), T.today());
  if (Number(expect || 0) !== (cur ? cur.id : 0)) throw new QueueError('The queue was just updated (double click or another screen). Please check and try again.', 409);
}

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T00:00:00`).getTime());

// ---------- smart call order & late grace window ----------
// Move an absent patient back so that `grace_shift` patients go before them (the one being called counts).
// After `grace_max` moves they are marked skipped (doctor can still Recall them).
function graceMove(d, t, remaining) {
  // Told to leave home, still within their travel time (+15 min)? It isn't their fault: hold their place
  // a little (move back without using up a grace chance).
  const enRoute = t.leave_sent_at && Date.now() - t.leave_sent_at < ((Number(t.travel_min) || 0) + 15) * 60000;
  const bumps = (t.bumps || 0) + (enRoute ? 0 : 1);
  if (enRoute) {
    const shift = Math.max(1, Number(d.grace_shift) || 2);
    const target = remaining[Math.min(shift - 1, remaining.length - 1)];
    const order = target ? target.queue_order + 0.01 + 0.001 * (t.id % 10) : t.queue_order;
    db.prepare(`UPDATE tokens SET status='waiting', queue_order=?, notified_turn=0, called_at=NULL WHERE id=?`).run(order, t.id);
    return { token: t, type: 'enroute_hold', shift };
  }
  if (bumps > Math.max(0, Number(d.grace_max) || 0)) {
    db.prepare(`UPDATE tokens SET status='skipped', bumps=? WHERE id=?`).run(bumps, t.id);
    return { token: t, type: 'missed' };
  }
  const shift = Math.max(1, Number(d.grace_shift) || 2);
  const target = remaining[Math.min(shift - 1, remaining.length - 1)];
  const order = target ? target.queue_order + 0.01 * bumps + 0.001 * (t.id % 10) : t.queue_order;
  db.prepare(`UPDATE tokens SET status='waiting', bumps=?, queue_order=?, notified_soon=0, notified_turn=0, called_at=NULL WHERE id=?`).run(bumps, order, t.id);
  return { token: t, type: 'late_moved', bumps, shift };
}

// Decide who to call: first patient (queue order) who has checked in. Absent patients ahead of them get the grace move.
// If nobody has checked in at all (clinic not using check-in) or smart call is off, plain queue order is used.
function callNext(doctorId) {
  const d = getDoctor(doctorId);
  const date = T.today();
  const now = T.nowLocalSql();
  const notices = [];
  let nextId = null;
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE tokens SET status='done', done_at=? WHERE doctor_id=? AND date=? AND status='serving'`).run(now, d.id, date);
    const waiting = db.prepare(`SELECT * FROM tokens WHERE doctor_id=? AND date=? AND status='waiting' ORDER BY queue_order`).all(d.id, date);
    let next = waiting[0] || null;
    const smart = Number(d.smart_call ?? 1) !== 0 && waiting.some((t) => t.arrived_at);
    if (smart && next && !next.arrived_at) {
      const idx = waiting.findIndex((t) => t.arrived_at);
      next = waiting[idx];
      const absentAhead = waiting.slice(0, idx);
      const remaining = waiting.slice(idx + 1).filter((t) => !absentAhead.includes(t));
      for (const t of absentAhead) notices.push(graceMove(d, t, [next, ...remaining]));
    }
    if (next) { db.prepare(`UPDATE tokens SET status='serving', called_at=? WHERE id=?`).run(now, next.id); nextId = next.id; }
    if (d.status === 'paused') { db.prepare(`UPDATE doctors SET status='available', status_note='', pause_until=NULL WHERE id=?`).run(d.id); pauseEnded(d.id); }
    queueMoved(d.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  for (const n of notices) events.emit('notice', n.token.id, n.type, n);   // before 'changed', so the new time goes out once
  events.emit('changed', d.id, date);
  return nextId ? getToken(nextId) : null;
}

function completeCurrent(doctorId) {
  const d = getDoctor(doctorId);
  const r = db.prepare(`UPDATE tokens SET status='done', done_at=? WHERE doctor_id=? AND date=? AND status='serving'`).run(T.nowLocalSql(), d.id, T.today());
  if (r.changes) queueMoved(d.id);
  events.emit('changed', d.id, T.today());
}

// Called patient not present: grace move (back by N places) or skipped after max moves, then call the next one
function skipCurrent(doctorId) {
  const d = getDoctor(doctorId);
  const date = T.today();
  const cur = db.prepare(`SELECT * FROM tokens WHERE doctor_id=? AND date=? AND status='serving'`).get(d.id, date);
  let notice = null;
  if (cur) {
    db.prepare(`UPDATE tokens SET arrived_at=NULL WHERE id=?`).run(cur.id);
    const remaining = db.prepare(`SELECT * FROM tokens WHERE doctor_id=? AND date=? AND status='waiting' ORDER BY queue_order`).all(d.id, date);
    // shift counts from the next patient called, so the absent one goes after `grace_shift` patients
    notice = graceMove(d, { ...cur, arrived_at: null }, remaining);
  }
  if (notice) events.emit('notice', notice.token.id, notice.type, notice);
  return callNext(d.id);
}

// Patient reached the clinic (app button, QR at reception, or marked by staff)
function checkIn(tokenId, on = true) {
  const t = getToken(tokenId);
  if (!['waiting', 'skipped'].includes(t.status) && on) throw new QueueError(`Token is already ${t.status}`);
  db.prepare('UPDATE tokens SET arrived_at=? WHERE id=?').run(on ? T.nowLocalSql() : null, t.id);
  events.emit('changed', t.doctor_id, t.date);
  return getToken(t.id);
}

// ---------- auto check-in by location (geofence) ----------
function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000; const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1); const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// The phone sends one position; we only compare it with the clinic and never store it.
function geoCheckIn(tokenId, lat, lng, accuracy) {
  const t = getToken(tokenId);
  const d = getDoctor(t.doctor_id);
  if (t.date !== T.today()) throw new QueueError('This token is not for today');
  if (t.arrived_at) return { arrived: true, already: true };
  if (d.clinic_lat == null || d.clinic_lng == null) throw new QueueError('Clinic location is not set up yet', 409);
  lat = Number(lat); lng = Number(lng); accuracy = Number(accuracy) || 9999;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new QueueError('Invalid location');
  if (accuracy > 300) throw new QueueError('Location is not accurate enough yet', 422);
  const dist = distanceM(lat, lng, d.clinic_lat, d.clinic_lng);
  const allowed = (Number(d.geofence_m) || 150) + Math.min(accuracy, 100);
  if (dist > allowed) return { arrived: false, distanceM: Math.round(dist) };
  checkIn(t.id, true);
  return { arrived: true, distanceM: Math.round(dist) };
}

function setTravel(tokenId, minutes) {
  const t = getToken(tokenId);
  const m = Math.max(0, Math.min(240, Math.round(Number(minutes) || 0)));
  db.prepare('UPDATE tokens SET travel_min=?, notified_leave=0 WHERE id=?').run(m || null, t.id);
  events.emit('changed', t.doctor_id, t.date);
}

// Skipped patient arrived: put them next in line
function recall(doctorId, tokenId) {
  const t = getToken(tokenId);
  if (t.doctor_id !== Number(doctorId)) throw new QueueError('Not your patient', 403);
  if (!['skipped', 'cancelled'].includes(t.status)) throw new QueueError('Only skipped/cancelled tokens can be recalled');
  const first = db.prepare(`SELECT MIN(queue_order) o FROM tokens WHERE doctor_id=? AND date=? AND status='waiting'`).get(t.doctor_id, t.date).o;
  const order = first != null ? first - 0.01 : t.queue_order;
  db.prepare(`UPDATE tokens SET status='waiting', queue_order=?, notified_soon=0, notified_turn=0, bumps=0, arrived_at=? WHERE id=?`).run(order, T.nowLocalSql(), t.id);
  events.emit('changed', t.doctor_id, t.date);
}

function cancelToken(tokenId, byDoctorId = null) {
  const t = getToken(tokenId);
  if (byDoctorId && t.doctor_id !== Number(byDoctorId)) throw new QueueError('Not your patient', 403);
  if (t.status !== 'waiting') throw new QueueError(`Token is already ${t.status}`);
  db.prepare(`UPDATE tokens SET status='cancelled' WHERE id=?`).run(t.id);
  events.emit('changed', t.doctor_id, t.date);
}

// available | paused (emergency, important work, running late, break) with optional expected minutes
function setStatus(doctorId, status, note = '', minutes = null) {
  if (!['available', 'paused'].includes(status)) throw new QueueError('Invalid status');
  const d = getDoctor(doctorId);
  if (onLeave(d)) throw new QueueError('You are marked on leave today. Turn leave off first.');
  let until = null;
  if (status === 'paused' && Number(minutes) > 0) until = new Date(Date.now() + Number(minutes) * 60000).toISOString();
  db.prepare('UPDATE doctors SET status=?, status_note=?, pause_until=?, leave_date=? WHERE id=?').run(status, status === 'paused' ? String(note || '') : '', until, T.today(), d.id);
  if (status === 'paused' && d.status !== 'paused') pauseStarted(d.id, note);
  if (status === 'available' && d.status === 'paused') pauseEnded(d.id);
  events.emit('changed', d.id, T.today());
}

// ---------- pause history & "is the queue really moving again?" ----------
function pauseStarted(doctorId, note = '') {
  db.prepare(`INSERT INTO doctor_pauses(doctor_id, date, started_at, note) VALUES(?,?,?,?)`).run(doctorId, T.today(), new Date().toISOString(), String(note || ''));
}
function pauseEnded(doctorId) {
  const now = new Date().toISOString();
  db.prepare(`UPDATE doctor_pauses SET ended_at=? WHERE doctor_id=? AND ended_at IS NULL`).run(now, doctorId);
  db.prepare(`UPDATE doctors SET resumed_at=? WHERE id=?`).run(now, doctorId);
}
// a patient left the cabin / the queue moved (Call Next, Done, Skip)
function queueMoved(doctorId) { db.prepare(`UPDATE doctors SET last_move_at=? WHERE id=?`).run(new Date().toISOString(), doctorId); }

// Share of OPD time this doctor usually loses to interruptions (last 14 days), e.g. 0.08 = 8 %.
// Used to add a small, learned allowance before telling patients to leave home.
function interruptionRate(d) {
  const since = T.addDays(T.today(), -14);
  const pauses = db.prepare(`SELECT started_at, COALESCE(ended_at, ?) ended_at, date FROM doctor_pauses WHERE doctor_id=? AND date>=?`).all(new Date().toISOString(), d.id, since);
  const days = db.prepare(`SELECT DISTINCT date FROM tokens WHERE doctor_id=? AND date>=? AND status='done'`).all(d.id, since).map((r) => r.date);
  const workMin = days.reduce((a, date) => a + Math.max(0, sessionInfo(d, date).workMin), 0);
  if (workMin < 120) return 0;                                    // not enough history yet
  const pauseMin = pauses.reduce((a, p) => a + Math.max(0, T.minutesBetween(new Date(p.started_at), new Date(p.ended_at))), 0);
  return Math.min(0.4, pauseMin / workMin);
}

// After the doctor comes back from a pause we don't trust the new times until the queue has actually
// moved (one patient called/finished) or STABLE_MIN minutes have passed without a new pause.
const STABLE_MIN = Number(process.env.STABLE_AFTER_RESUME_MIN || 10);
function flowState(d) {
  if (d.status === 'paused') return { confirmed: false, reason: 'paused' };
  if (!d.resumed_at || d.resumed_at.slice(0, 10) < new Date(Date.now() - 86400000).toISOString().slice(0, 10)) return { confirmed: true };
  const resumed = new Date(d.resumed_at);
  if (d.last_move_at && new Date(d.last_move_at) > resumed) return { confirmed: true };
  if (Date.now() - resumed.getTime() >= STABLE_MIN * 60000) return { confirmed: true };
  return { confirmed: false, reason: 'just_resumed' };
}

// When should this patient leave home? Tied to real queue progress, not just the clock:
//  - never while the doctor is paused or has only just resumed (wait for a patient to exit first)
//  - only when few enough patients are ahead (their exits are what actually bring your turn)
//  - with a learned allowance for this doctor's usual interruptions
function leavePlan(d, t, e, ctx = {}) {
  if (!e || !t.travel_min) return null;
  const avg = ctx.avg || avgConsultMin(d.id).avg;
  const flow = ctx.flow || flowState(d);
  const rate = ctx.rate ?? interruptionRate(d);
  const allowance = Math.min(30, Math.round(rate * e.waitMin));
  const buffer = Number(d.buffer_min) || 0;
  const leaveAt = new Date(new Date(e.eta).getTime() + (allowance - buffer - t.travel_min) * 60000);
  const aheadGate = Math.ceil((t.travel_min + buffer) / Math.max(1, avg)) + 1;
  let hold = null;
  if (!flow.confirmed) hold = flow.reason === 'paused' ? 'paused' : 'just_resumed';
  else if (e.ahead > aheadGate && leaveAt <= new Date()) hold = 'queue_slow';   // clock says go, but the queue hasn't moved enough
  return { leaveAt, allowance, aheadGate, hold };
}

// Extend an ongoing pause ("10 more minutes")
function extendPause(doctorId, minutes) {
  const d = getDoctor(doctorId);
  if (d.status !== 'paused') throw new QueueError('Not paused');
  const from = d.pause_until && new Date(d.pause_until) > new Date() ? new Date(d.pause_until) : new Date();
  db.prepare('UPDATE doctors SET pause_until=? WHERE id=?').run(new Date(from.getTime() + Number(minutes) * 60000).toISOString(), d.id);
  events.emit('changed', d.id, T.today());
}

// Leave for today: block bookings, cancel today's waiting tokens. Returns cancelled tokens (to notify).
function setLeave(doctorId, on, note = '') {
  const d = getDoctor(doctorId);
  const today = T.today();
  let cancelled = [];
  if (on) {
    cancelled = db.prepare(`SELECT * FROM tokens WHERE doctor_id=? AND date=? AND status='waiting'`).all(d.id, today);
    db.prepare(`UPDATE tokens SET status='cancelled', notes=TRIM(COALESCE(notes,'') || ' [doctor leave]') WHERE doctor_id=? AND date=? AND status='waiting'`).run(d.id, today);
    db.prepare(`UPDATE tokens SET status='done', done_at=? WHERE doctor_id=? AND date=? AND status='serving'`).run(T.nowLocalSql(), d.id, today);
    if (d.status === 'paused') pauseEnded(d.id);
    db.prepare(`UPDATE doctors SET status='off', status_note=?, leave_date=?, pause_until=NULL WHERE id=?`).run(String(note || ''), today, d.id);
  } else {
    db.prepare(`UPDATE doctors SET status='available', status_note='', leave_date=NULL, pause_until=NULL WHERE id=?`).run(d.id);
  }
  events.emit('changed', d.id, today);
  return cancelled;
}

function addNote(doctorId, tokenId, notes) {
  const t = getToken(tokenId);
  if (t.doctor_id !== Number(doctorId)) throw new QueueError('Not your patient', 403);
  db.prepare('UPDATE tokens SET notes=? WHERE id=?').run(String(notes || '').slice(0, 2000), t.id);
}

// ---------- stats & history (for dashboard + doctor AI) ----------
function stats(doctorId, days = 7) {
  const d = getDoctor(doctorId);
  const since = T.addDays(T.today(), -(days - 1));
  const rows = db.prepare(`SELECT date,
      COUNT(*) total,
      SUM(status='done') done,
      SUM(status='skipped') skipped,
      SUM(status='cancelled') cancelled,
      SUM(source='walkin') walkins,
      AVG(CASE WHEN status='done' THEN (julianday(done_at)-julianday(called_at))*1440 END) avg_min,
      AVG(CASE WHEN called_at IS NOT NULL AND substr(booked_at,1,10)=date THEN (julianday(called_at)-julianday(booked_at))*1440 END) avg_wait_min
    FROM tokens WHERE doctor_id=? AND date>=? AND date<=? GROUP BY date ORDER BY date`).all(d.id, since, T.today());
  return rows.map((r) => ({ ...r, avg_min: r.avg_min ? Math.round(r.avg_min * 10) / 10 : null, avg_wait_min: r.avg_wait_min ? Math.round(r.avg_wait_min) : null }));
}

function patientHistory(doctorId, phone) {
  phone = normPhone(phone);
  return db.prepare(`SELECT date, number, patient_name, age, reason, notes, status FROM tokens
    WHERE doctor_id=? AND phone=? ORDER BY date DESC, number DESC LIMIT 20`).all(Number(doctorId), phone);
}

module.exports = {
  events, QueueError,
  getDoctor, listDoctors, publicDoctor, updateDoctor, createDoctor,
  avgConsultMin, sessionInfo, capacity, flowState, leavePlan, interruptionRate, slotsFor, slotStatus, viewContext, assertCurrent, isDate, computeEtas, publicState, tokensFor, tokenView,
  book, getToken, getTokenWithKey, findByPhone,
  callNext, completeCurrent, skipCurrent, recall, checkIn, geoCheckIn, distanceM, setTravel, cancelToken, setStatus, extendPause, setLeave, onLeave, addNote,
  stats, patientHistory, normPhone, BOOK_DAYS_AHEAD,
};
