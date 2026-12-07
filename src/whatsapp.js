// WhatsApp booking bot. n8n receives the WhatsApp message, POSTs it here, and sends our `reply` back.
// Menu-driven (reliable, no AI cost); free-text questions go to the AI assistant when AI_API_KEY is set.
const { db } = require('./db');
const queue = require('./queue');
const ai = require('./ai');
const T = require('./time');

const CLINIC = process.env.CLINIC_NAME || 'Our Clinic';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const SESSION_TTL = 30 * 60 * 1000;

const MENU = () => `Namaste! 🙏 *${CLINIC}*\nReply with a number:\n\n*1* – Aaj ka slot book karein\n*2* – Mera visiting time\n*3* – Abhi kaun sa token chal raha hai\n*4* – Token cancel karein\n*5* – Main clinic pahunch gaya (check-in)\n\n_Kabhi bhi *0* bhejein menu ke liye._`;

function getSession(phone) {
  const row = db.prepare('SELECT * FROM wa_sessions WHERE phone=?').get(phone);
  if (!row || Date.now() - row.updated_at > SESSION_TTL) return { step: 'menu' };
  try { return JSON.parse(row.state); } catch { return { step: 'menu' }; }
}
function saveSession(phone, state) {
  db.prepare('INSERT INTO wa_sessions(phone,state,updated_at) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at')
    .run(phone, JSON.stringify(state), Date.now());
}

const liveLink = (t) => (PUBLIC_URL ? `\nLive: ${PUBLIC_URL}/?t=${t.id}.${t.access_key}` : '');
const todaysTokens = (phone, statuses = ['waiting', 'serving']) =>
  db.prepare(`SELECT * FROM tokens WHERE phone=? AND date=? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY number`).all(phone, T.today(), ...statuses);

function visitText(t) {
  const v = queue.tokenView(t);
  if (v.status === 'serving') return `*Token #${v.number}* – ${v.doctorName}\n🔔 Aapki baari abhi hai! Cabin mein jaayein.`;
  const e = v.eta;
  if (!e) return `*Token #${v.number}* – ${v.doctorName}: ${v.status}`;
  const lines = [
    `*Token #${v.number}* – ${v.doctorName}`,
    `🕒 Visiting time: *${e.etaText}*${v.delayMin >= 5 ? ` (${v.delayMin} min late, pehle ${v.originalTimeText})` : v.delayMin <= -5 ? ` (${-v.delayMin} min early)` : ''}`,
    `👥 Aage: ${e.ahead} patient`,
    v.arrived ? '✅ Checked in – cabin ke paas wait karein' : v.leaveByText ? `🚗 Ghar se nikliye: *${v.leaveByText}* tak` : `📍 Pahunchiye: *${v.arriveByText}* tak`,
  ];
  if (v.pause) lines.push(`⏸ Doctor: ${v.pause.note || 'break'}${v.pause.untilText ? `, wapas ~${v.pause.untilText}` : ''}`);
  if (v.bumps > 0 && !v.arrived) lines.push(`⚠️ Aap late the – pahunchte hi *5* bhejein (check-in).`);
  return lines.join('\n') + liveLink(t);
}

function availableDoctors() {
  return queue.listDoctors().filter((d) => !d.on_leave && queue.sessionInfo(queue.getDoctor(d.id), T.today()).works);
}

function slotsText(doctorId) {
  const slots = queue.slotStatus(doctorId, T.today()).filter((x) => x.available).slice(0, 15);
  return { slots, text: slots.map((x, i) => `*${i + 1}* – ${x.label} (${x.left} left)`).join('\n') };
}

function startSlots(state, doctorId) {
  const d = queue.getDoctor(doctorId);
  const { slots, text } = slotsText(d.id);
  if (!slots.length) return { state: { step: 'menu' }, reply: `${d.name} ke aaj ke saare slots full / khatam ho gaye hain. Kal subah phir check karein.\n\n*0* – Menu` };
  return { state: { step: 'slot', doctorId: d.id, slots: slots.map((x) => x.start) }, reply: `*${d.name}* – aaj ke free slots:\n\n${text}\n\nSlot ka number bhejein.` };
}

async function handle({ phone: rawPhone, text: rawText, name: profileName }) {
  const phone = queue.normPhone(rawPhone);
  if (!/^[6-9]\d{9}$/.test(phone)) return { reply: 'Sorry, abhi sirf Indian mobile numbers support hote hain.' };
  const text = String(rawText || '').trim().slice(0, 1000);
  const low = text.toLowerCase();
  let state = getSession(phone);
  let reply;

  const urgent = require('./security').detectEmergency(text);
  if (urgent) { saveSession(phone, { step: 'menu' }); return { to: `91${phone}`, reply: urgent }; }
  if (['0', 'menu', 'hi', 'hii', 'hello', 'hey', 'namaste', 'start', 'help'].includes(low)) state = { step: 'menu' };
  const n = Number(low);

  try {
    switch (state.step) {
      case 'doctor': {
        const docs = state.doctors.map((id) => queue.getDoctor(id));
        if (!(n >= 1 && n <= docs.length)) { reply = 'Doctor ka number bhejein, ya *0* menu ke liye.'; break; }
        ({ state, reply } = startSlots(state, docs[n - 1].id));
        break;
      }
      case 'slot': {
        if (!(n >= 1 && n <= state.slots.length)) { reply = 'Slot ka number bhejein (jaise *1*), ya *0* menu ke liye.'; break; }
        state = { ...state, step: 'name', slot: state.slots[n - 1] };
        reply = `Patient ka naam likhiye.${profileName ? `\n(Ya *1* bhejein agar naam *${profileName}* hai)` : ''}`;
        break;
      }
      case 'name': {
        const name = low === '1' && profileName ? profileName : text;
        if (name.length < 2 || /^\d+$/.test(name)) { reply = 'Kripya patient ka naam likhiye.'; break; }
        const reasons = queue.publicDoctor(queue.getDoctor(state.doctorId)).specialty_info.reasons;
        state = { ...state, step: 'reason', name: name.slice(0, 60), reasons };
        reply = `Kis wajah se aa rahe hain?\n\n${reasons.map((r, i) => `*${i + 1}* – ${r}`).join('\n')}\n\nNumber bhejein ya apni baat likhein.`;
        break;
      }
      case 'reason': {
        const reason = n >= 1 && n <= (state.reasons || []).length ? state.reasons[n - 1] : text.slice(0, 120);
        if (!reason) { reply = 'Wajah ka number bhejein ya likhein.'; break; }
        state = { ...state, step: 'travel', reason };
        reply = 'Ghar se clinic pahunchne mein kitne minute lagte hain? (jaise *10*, *20*, *30*)\nHum aapko sahi samay pe nikalne ka message bhejenge.';
        break;
      }
      case 'travel': {
        const travel = Math.round(Number(low.replace(/[^\d]/g, '')));
        if (!(travel >= 0 && travel <= 240) || low.replace(/[^\d]/g, '') === '') { reply = 'Minute number mein bhejein, jaise *15*.'; break; }
        const r = queue.book({ doctorId: state.doctorId, date: T.today(), slot: state.slot, name: state.name, reason: state.reason, phone, travelMin: travel, source: 'whatsapp' });
        const t = queue.getToken(r.id);
        state = { step: 'menu' };
        reply = `✅ *Booking confirmed*\n\n${visitText(t)}\n\n📝 *Aane se pehle:* ${queue.tokenView(t).instructions}\n\nDoctor late hone par ya time badalne par hum yahin message karenge. Clinic pahunchkar *5* bhejein (check-in).`;
        break;
      }
      case 'cancel': {
        if (!(n >= 1 && n <= state.ids.length)) { reply = 'Token ka number bhejein, ya *0* menu ke liye.'; break; }
        const t = queue.getToken(state.ids[n - 1]);
        queue.cancelToken(t.id);
        state = { step: 'menu' };
        reply = `Token #${t.number} cancel ho gaya. 👍\n\n*0* – Menu`;
        break;
      }
      default: { // menu
        if (low === '1') {
          const docs = availableDoctors();
          if (!docs.length) { reply = 'Aaj koi doctor available nahi hai (leave / clinic band). Kal subah phir check karein.'; break; }
          if (docs.length === 1) { ({ state, reply } = startSlots(state, docs[0].id)); break; }
          state = { step: 'doctor', doctors: docs.map((d) => d.id) };
          reply = `Doctor chuniye:\n\n${docs.map((d, i) => `*${i + 1}* – ${d.name}${d.specialty ? ` (${d.specialty})` : ''}`).join('\n')}`;
        } else if (low === '2') {
          const toks = todaysTokens(phone);
          reply = toks.length ? toks.map(visitText).join('\n\n') : 'Aaj aapka koi active token nahi hai. *1* bhejein booking ke liye.';
        } else if (low === '3') {
          reply = queue.listDoctors().map((d) => {
            const s = queue.publicState(d.id);
            if (s.doctor.on_leave) return `*${d.name}*: aaj leave par hain`;
            return `*${d.name}*: abhi token *#${s.current?.number ?? '–'}* chal raha hai, ${s.counts.waiting} waiting${s.doctor.pause ? ` · ⏸ ${s.doctor.pause.note}` : ''}${s.delayMin >= 5 ? ` · ~${s.delayMin} min late` : ''}`;
          }).join('\n');
        } else if (low === '4') {
          const toks = todaysTokens(phone, ['waiting']);
          if (!toks.length) { reply = 'Cancel karne ke liye koi active token nahi hai.'; break; }
          state = { step: 'cancel', ids: toks.map((t) => t.id) };
          reply = `Kaunsa token cancel karna hai?\n\n${toks.map((t, i) => `*${i + 1}* – Token #${t.number} (${t.patient_name})`).join('\n')}`;
        } else if (low === '5') {
          const toks = todaysTokens(phone, ['waiting', 'skipped']);
          if (!toks.length) { reply = 'Aaj aapka koi token nahi mila. *1* bhejein booking ke liye.'; break; }
          toks.forEach((t) => queue.checkIn(t.id, true));
          reply = `✅ Check-in ho gaya. Aapki baari aane par message aayega.\n\n${toks.map((t) => visitText(queue.getToken(t.id))).join('\n\n')}`;
        } else if (ai.aiEnabled() && text && !['1', '2', '3', '4', '5'].includes(low) && state.step === 'menu' && !['0', 'menu', 'hi', 'hii', 'hello', 'hey', 'namaste', 'start', 'help'].includes(low)) {
          const myTokens = todaysTokens(phone, ['waiting', 'serving', 'skipped']).map((t) => ({ id: t.id, key: t.access_key }));
          const r = await ai.patientChat([{ role: 'user', content: `${text}\n\n(Message via WhatsApp from ${phone})` }], myTokens);
          reply = `${r.reply}\n\n_*0* – Menu_`;
        } else {
          reply = MENU();
        }
      }
    }
  } catch (e) {
    state = { step: 'menu' };
    reply = `⚠️ ${e.message}\n\n*0* – Menu`;
  }
  saveSession(phone, state);
  return { to: `91${phone}`, reply };
}

// Accepts {phone, text, name} or the raw WhatsApp Cloud API / n8n WhatsApp Trigger payload.
function extract(body = {}) {
  if (body.phone || body.from) return { phone: body.phone || body.from, text: body.text ?? body.message ?? '', name: body.name || '' };
  const value = body.entry?.[0]?.changes?.[0]?.value || body.value || body;
  const msg = value.messages?.[0];
  if (!msg) return null; // delivery/read status updates etc.
  const text = msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || '';
  return { phone: msg.from, text, name: value.contacts?.[0]?.profile?.name || '' };
}

// Messages from the same phone are handled one after another (a fast double message must not
// read the same session twice and book twice).
const chains = new Map();
function handleSerial(msg) {
  const key = queue.normPhone(msg.phone);
  const prev = chains.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => handle(msg));
  chains.set(key, run);
  run.finally(() => { if (chains.get(key) === run) chains.delete(key); }).catch(() => {});
  return run;
}

module.exports = { handle: handleSerial, extract };
