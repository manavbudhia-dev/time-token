// Patient app
hydrateIcons();
$('#aiBadge').innerHTML = AI_BADGE;
$('#orb').innerHTML = AI_BADGE;
const socket = io();
let config = {};
let doctors = [];
let myTokens = store.get('myTokens', []);      // [{id, key}]
const tokenViews = new Map();                    // id -> latest view
let bookSel = { doctorId: null, slot: null };
let liveDoctorId = null;

// ---------- tabs ----------
function showTab(name) {
  $$('main > section').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${name}`));
  $$('.ptabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  if (name === 'book') loadSlots();
  window.scrollTo(0, 0);
}
$$('.ptabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) showTab(g.dataset.goto); });

// ---------- init ----------
async function init() {
  config = await api('/api/config');
  $('#clinicName').textContent = config.clinicName;
  document.title = `${config.clinicName} – Token`;
  if (!config.aiEnabled) $('#aiPill').textContent = 'Basic';
  doctors = await api('/api/doctors');
  const opts = doctors.map((d) => `<option value="${d.id}">${d.specialty_info.emoji} ${esc(d.name)} – ${esc(d.specialty || d.specialty_info.label)}</option>`).join('');
  $('#liveDoctor').innerHTML = opts; $('#bookDoctor').innerHTML = opts;

  const params = new URLSearchParams(location.search);
  const pre = params.get('doctor');
  if (pre && doctors.some((d) => String(d.id) === pre)) { $('#liveDoctor').value = pre; $('#bookDoctor').value = pre; }
  watchDoctor($('#liveDoctor').value);
  bookSel.doctorId = $('#bookDoctor').value;

  $('#bTravel').value = store.get('travelMin', '');
  // opened from a WhatsApp link: ?t=<id>.<key>
  const link = params.get('t');
  if (link && link.includes('.')) {
    const [id, key] = link.split('.');
    try { const v = await api(`/api/tokens/${id}?key=${encodeURIComponent(key)}`); saveToken({ ...v, accessKey: key }); } catch { /* invalid link */ }
  }
  myTokens.forEach((t) => socket.emit('watch_token', t));
  await refreshMine();
  // scanned the check-in QR at reception: ?checkin=<doctorId>
  const ci = params.get('checkin');
  if (ci) {
    const mine = [...tokenViews.values()].filter((v) => String(v.doctorId) === ci && v.date === config.today && ['waiting', 'skipped'].includes(v.status));
    if (!mine.length) toast('No booking found on this phone for today. Please book or ask reception.', 5000);
    for (const v of mine) await checkIn(v.id, true);
    history.replaceState(null, '', '/');
  }
  showTab(params.get('token') || params.get('t') || params.get('checkin') ? 'mine' : 'live');
  registerSW();
}

// ---------- live ----------
function watchDoctor(id) { liveDoctorId = Number(id); socket.emit('watch_doctor', liveDoctorId); }
$('#liveDoctor').addEventListener('change', (e) => watchDoctor(e.target.value));

socket.on('connect', () => { $('#connPill').style.opacity = 1; if (liveDoctorId) watchDoctor(liveDoctorId); myTokens.forEach((t) => socket.emit('watch_token', t)); });
socket.on('disconnect', () => { $('#connPill').style.opacity = 0.4; });

socket.on('state', (s) => {
  if (s.doctor.id !== liveDoctorId) return;
  const prev = $('#nowNumber').textContent;
  const now = s.current ? String(s.current.number) : '–';
  $('#nowNumber').textContent = s.current ? `#${now}` : now;
  if (prev !== now && prev !== '–') { $('#nowNumber').animate([{ transform: 'scale(1.15)' }, { transform: 'scale(1)' }], 400); }
  $('#nowSince').textContent = s.current ? `inside for ${sinceText(s.current.since)}` : (s.counts.waiting ? 'Waiting for doctor to call' : 'No one in queue');
  $('#docStatus').innerHTML = statusPill(s.doctor);
  $('#stWaiting').textContent = s.counts.waiting;
  $('#stAvg').textContent = s.avgMin;
  $('#stDone').textContent = s.counts.done;
  $('#nextLine').textContent = s.nextNumbers.length
    ? `Next: ${s.nextNumbers.map((n) => '#' + n).join(', ')} · Queue ends approx ${s.finishText}`
    : `Timing ${s.doctor.start_time}–${s.doctor.end_time}`;
  const p = s.doctor.pause;
  $('#liveBanner').innerHTML = s.doctor.on_leave
    ? `<div class="state-card bad" style="margin-bottom:12px">${icon('calendar')}<div><b>Doctor is on leave today</b><p>No consultations or bookings today. Please check tomorrow.</p></div></div>`
    : p ? `<div class="state-card warn" style="margin-bottom:12px">${icon('pause')}<div><b>Doctor paused</b><p>${pauseLine(p)}. Visiting times are updated automatically.</p></div></div>`
    : s.delayMin >= 5 ? `<div class="state-card warn" style="margin-bottom:12px">${icon('alarm')}<div><b>Running about ${s.delayMin} min late</b><p>Your visiting time below already includes the delay.</p></div></div>` : '';
  renderLiveMine();
});

function renderLiveMine() {
  const mine = [...tokenViews.values()].filter((v) => v.doctorId === liveDoctorId && v.date === config.today && ['waiting', 'serving'].includes(v.status));
  $('#liveMine').innerHTML = mine.map((v) => `
    <div class="card row" style="border-color:var(--brand-500);margin-bottom:12px" data-goto="mine">
      <div class="grow"><span class="muted small">My Token</span><div style="font-size:30px;font-weight:800;color:var(--brand-900);letter-spacing:-1px">#${v.number}</div></div>
      <div style="text-align:right">${v.status === 'serving' ? '<span class="pill ok">Your turn now!</span>' : `<div class="muted small">Visit at</div><b style="font-size:18px">${esc(v.eta?.etaText || '–')}</b><div class="muted small">${v.eta?.ahead ?? '–'} ahead${v.delayMin >= 5 ? ` · ${v.delayMin} min late` : ''}</div>`}</div>
      ${icon('chevronRight')}
    </div>`).join('');
}

// ---------- booking: today's time slots only ----------
$('#bookDoctor').addEventListener('change', (e) => { bookSel.doctorId = e.target.value; bookSel.slot = null; loadSlots(); });

function renderReasons() {
  const d = doctors.find((x) => String(x.id) === String(bookSel.doctorId));
  const cur = $('#bReason').value;
  $('#reasonChips').innerHTML = d ? d.specialty_info.reasons.map((r) => `<button type="button" class="${r === cur ? 'sel' : ''}">${esc(r)}</button>`).join('') : '';
}
$('#reasonChips').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  $('#bReason').value = b.classList.contains('sel') ? '' : b.textContent;
  renderReasons();
});
$('#bReason').addEventListener('input', renderReasons);

async function loadSlots() {
  bookSel.doctorId = $('#bookDoctor').value;
  renderReasons();
  const el = $('#slots'); const st = $('#bookState');
  $('#todayPill').textContent = new Date(`${config.today}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
  el.innerHTML = '<span class="muted small">Loading slots…</span>'; st.innerHTML = '';
  try {
    const r = await api(`/api/doctors/${bookSel.doctorId}/slots`);
    const closed = (iconName, title, text, cls = '') => { st.innerHTML = `<div class="state-card ${cls}">${icon(iconName)}<div><b>${title}</b><p>${text}</p></div></div>`; el.innerHTML = ''; $('#slotLabel').classList.add('hidden'); renderSummary([]); };
    if (r.onLeave) return closed('calendar', 'Doctor is on leave today', `${r.note ? esc(r.note) + '. ' : ''}No bookings today. Please check again tomorrow morning.`, 'bad');
    if (!r.works) return closed('calendar', 'Clinic closed today', 'Please check again tomorrow morning.', 'bad');
    const visible = r.slots.filter((x) => !x.past);
    if (r.sessionOver || !visible.length) return closed('clock', "Today's OPD is over", `Timing ${esc(r.timing)}. Booking for tomorrow opens tomorrow.`);
    $('#slotLabel').classList.remove('hidden');
    if (!visible.some((x) => x.start === bookSel.slot && x.available)) bookSel.slot = visible.find((x) => x.available)?.start || null;
    if (!bookSel.slot) return closed('ticket', 'All slots are full today', 'Please check again tomorrow morning, or visit the clinic as a walk-in.');
    const group = (x) => { const h = Number(x.start.slice(0, 2)); return h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : 'Evening'; };
    let html = ''; let cur = '';
    for (const x of visible) {
      if (group(x) !== cur) { cur = group(x); html += `<div class="slot-group">${cur}</div>`; }
      html += `<button type="button" class="slot ${x.available ? '' : 'full'} ${x.start === bookSel.slot ? 'sel' : ''}" data-slot="${x.start}" ${x.available ? '' : 'disabled'}>
        <b>${esc(x.label)}</b><span>${x.available ? `${x.left} left` : 'Full'}</span></button>`;
    }
    el.innerHTML = `<div class="slot-grid">${html}</div>`;
    renderSummary(visible);
    const sel = el.querySelector('.slot.sel'); const grid = el.querySelector('.slot-grid');
    if (sel && grid) grid.scrollTop = sel.offsetTop - grid.offsetTop - 40;
  } catch (e) { el.innerHTML = `<span class="error">${esc(e.message)}</span>`; }
}
$('#slots').addEventListener('click', (e) => {
  const b = e.target.closest('.slot'); if (!b || b.disabled) return;
  bookSel.slot = b.dataset.slot;
  loadSlots();
});
const instrHtml = (txt) => (txt ? `<div class="instr">${icon('alert')}<span><b>Before you come:</b> ${esc(txt)}</span></div>` : '');
function renderSummary(slots) {
  const x = slots.find((s) => s.start === bookSel.slot);
  $('#slotSummary').innerHTML = x
    ? `<div class="reach" style="margin-top:12px">${icon('clock')}<span>Visit today between <b>${esc(x.label)}</b><br><span class="muted">Token #${x.nextNumber} · we'll update your time live if the doctor is delayed</span></span></div>${instrHtml(doctors.find((d) => String(d.id) === String(bookSel.doctorId))?.specialty_info.instructions)}` : '';
  $('#bookBtn').disabled = !x;
}

$('#bookForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#bookErr').textContent = '';
  if (!bookSel.slot) { $('#bookErr').textContent = 'Please select a time slot'; return; }
  $('#bookBtn').disabled = true;
  try {
    const t = await api('/api/book', { method: 'POST', body: { doctorId: Number(bookSel.doctorId), slot: bookSel.slot, travelMin: $('#bTravel').value || null, name: $('#bName').value, phone: $('#bPhone').value, age: $('#bAge').value, reason: $('#bReason').value } });
    store.set('travelMin', $('#bTravel').value);
    saveToken(t);
    $('#bookForm').reset();
    $('#bTravel').value = store.get('travelMin', '');
    showTab('mine');
    toast(`Token #${t.number} booked!`);
    if ('Notification' in window && Notification.permission === 'default') setTimeout(() => enableAlerts(t.id), 600);
  } catch (err) { $('#bookErr').textContent = err.message; loadSlots(); }
  finally { $('#bookBtn').disabled = false; }
});
$('#bookForm').addEventListener('input', () => { $('#bookErr').textContent = ''; });

function saveToken(t) {
  if (!myTokens.some((m) => m.id === t.id)) myTokens.push({ id: t.id, key: t.accessKey });
  store.set('myTokens', myTokens);
  tokenViews.set(t.id, t);
  socket.emit('watch_token', { id: t.id, key: t.accessKey });
  renderMine();
}

// ---------- my tokens ----------
async function refreshMine() {
  const keep = [];
  for (const m of myTokens) {
    try {
      const v = await api(`/api/tokens/${m.id}?key=${encodeURIComponent(m.key)}`);
      // forget old finished tokens after their day
      if (v.date < config.today && v.status !== 'waiting') continue;
      tokenViews.set(v.id, v); keep.push(m);
    } catch (e) { if (e.status !== 403 && e.status !== 404) keep.push(m); }
  }
  myTokens = keep; store.set('myTokens', myTokens);
  renderMine(); renderLiveMine();
  geoTick();
}

socket.on('token', (v) => { tokenViews.set(v.id, v); renderMine(); renderLiveMine(); });

const WAVE = '<svg class="wave" viewBox="0 0 300 120" preserveAspectRatio="none"><path d="M0 70 C70 20 140 110 210 55 S290 20 300 30 V0 H0Z" fill="#dff3ed"/><path d="M60 90 C120 40 190 120 300 60" stroke="#c9ebe2" stroke-width="2" fill="none"/></svg>';
const fmtWait = (m) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`);

// What to tell the patient about leaving home – synced with real queue movement
function leaveLine(v) {
  if (v.leaveSent) return `<b>You've been told to leave.</b> On the way? Check in when you reach – your place is protected while you travel.`;
  if (v.leaveHold === 'paused') return `<b>Don't leave home yet.</b> The doctor is away right now – we'll tell you when to leave once patients are moving again.`;
  if (v.leaveHold === 'just_resumed') return `<b>Don't leave home yet.</b> The doctor has just come back – we'll confirm once the next patient is done.`;
  if (v.leaveHold === 'queue_slow') return `<b>Not yet.</b> The queue is moving slower than planned – we'll tell you when ${v.eta ? 'fewer patients are ahead' : 'to leave'}.`;
  if (v.leaveByText) return `Leave home around <b>${esc(v.leaveByText)}</b> – we'll send a "leave now" alert`;
  return `Reach the clinic by <b>${esc(v.arriveByText)}</b>`;
}

function pauseLine(p) {
  if (!p) return '';
  const back = p.untilText ? (p.minsLeft >= 0 ? `back approx ${esc(p.untilText)}` : `was expected by ${esc(p.untilText)}, still away`) : 'back soon';
  return `${esc(p.note || 'Doctor is away')} · ${back}`;
}

function renderMine() {
  const list = [...tokenViews.values()].filter((v) => v.date === config.today)
    .sort((a, b) => a.number - b.number);
  if (!list.length) {
    $('#mineList').innerHTML = `<div class="token-card" style="text-align:center">${WAVE}<div style="position:relative"><div class="tile mint" style="display:inline-flex;margin-bottom:10px"><div class="t-ic">${icon('clock')}</div></div><p class="muted">No visit booked for today.</p><button class="btn" data-goto="book">${icon('calendar')}Book today's slot</button></div></div>`;
    return;
  }
  const pushOn = 'Notification' in window && Notification.permission === 'granted';
  $('#mineList').innerHTML = list.map((v) => {
    const e = v.eta;
    const late = v.delayMin >= 5; const early = v.delayMin <= -5;
    let hero = ''; let body = '';
    if (v.status === 'waiting' && e) {
      hero = `
        <span class="lbl">Your visiting time</span>
        <div class="vtime">${esc(e.etaText)}</div>
        ${late ? `<div class="delay late">${icon('alarm')} ${v.delayMin} min late <s>${esc(v.originalTimeText)}</s></div>`
          : early ? `<div class="delay early">${icon('check')} ${-v.delayMin} min early <s>${esc(v.originalTimeText)}</s></div>`
          : '<div class="delay ontime">On time</div>'}`;
      const pct = Math.max(6, Math.round(100 / (e.ahead + 1)));
      body = `
        ${v.pause ? `<div class="reach warnbox">${icon('pause')}<span><b>Doctor paused:</b> ${pauseLine(v.pause)}.<br><span class="muted">Your time is adjusted automatically.</span></span></div>` : ''}
        <div class="seg"><div class="fill" style="width:${pct}%"></div>${[40, 60, 80, 96].map((x) => (x > pct ? `<span class="pip" style="left:${x}%"></span>` : '')).join('')}</div>
        <div class="tiles3">
          <div class="tile mint"><div class="t-ic">${icon('users')}</div><b>${e.ahead}</b><span>ahead of you</span></div>
          <div class="tile mint"><div class="t-ic">${icon('ticket')}</div><b>#${v.number}</b><span>your token</span></div>
          <div class="tile mint"><div class="t-ic">${icon('hourglass')}</div><b>${fmtWait(e.waitMin)}</b><span>wait</span></div>
        </div>
        ${!v.arrived ? instrHtml(v.instructions) : ''}
        ${!v.arrived ? geoCardHtml(v) : ''}
        ${v.bumps > 0 && !v.arrived ? `<div class="reach warnbox">${icon('alert')}<span><b>You missed your turn</b> – moved back ${v.graceShift} places (grace ${v.bumps}/${v.graceMax}). Check in as soon as you reach.</span></div>` : ''}
        ${v.arrived
          ? `<div class="reach">${icon('check')}<span><b>You're checked in.</b> Please wait near the cabin – we'll alert you when it's your turn.</span></div>`
          : `<div class="reach ${v.leaveHold && !v.leaveSent ? 'holdbox' : ''}">${icon('alarm')}<span>${leaveLine(v)}<br><span class="muted">${v.travelMin ? `${v.travelMin} min travel + ` : ''}${v.bufferMin} min buffer${v.allowanceMin ? ` + ${v.allowanceMin} min for usual interruptions` : ''} · updates live</span></span>
              <select class="travel-sel" data-travel="${v.id}" title="Travel time">${[['', 'Travel?'], [5, '5m'], [10, '10m'], [15, '15m'], [20, '20m'], [30, '30m'], [45, '45m'], [60, '1h'], [90, '1.5h']].map(([val, l]) => `<option value="${val}" ${String(v.travelMin || '') === String(val) ? 'selected' : ''}>${l}</option>`).join('')}</select></div>`}`;
    } else if (v.status === 'serving') {
      hero = '<span class="lbl">Now</span><div class="vtime" style="color:var(--ok)">Your turn!</div>';
      body = `<div class="reach" style="background:var(--ok-bg)">${icon('bell')}<span>Please go to <b>${esc(v.doctorName)}</b>'s cabin.</span></div>`;
    } else if (v.status === 'skipped') {
      hero = '<span class="lbl">Status</span><div class="vtime" style="color:var(--warn)">Missed</div>';
      body = `<div class="reach warnbox">${icon('alert')}<span>You were called but not present. Please inform the reception; the doctor can call you next.</span></div>`;
    } else if (v.status === 'cancelled') {
      hero = '<span class="lbl">Status</span><div class="vtime" style="color:var(--bad)">Cancelled</div>';
      body = v.cancelReason === 'leave' ? `<div class="reach badbox">${icon('calendar')}<span><b>${esc(v.doctorName)} is on leave today.</b><br>Please check the app again tomorrow morning.</span></div>` : '';
    } else {
      hero = '<span class="lbl">Status</span><div class="vtime" style="color:var(--muted)">Visit done</div>';
    }
    return `
      <div class="token-card ${v.status === 'serving' ? 'serving' : ''}">
        ${WAVE}
        <div class="head">
          <div>${hero}</div>
          <div class="who"><b>${esc(v.doctorName)}</b><br>Today${v.slot ? `<br><span class="small">Slot ${esc(v.slot)}</span>` : ''}<br>${esc(v.patientName)}<br><span class="pill" style="margin-top:4px">Token #${v.number}</span></div>
        </div>
        ${body}
        ${v.status === 'waiting' ? `<div class="token-actions">
          ${v.arrived ? `<span class="btn soft" style="cursor:default">${icon('check')}Checked in</span>` : `<button class="btn" data-checkin="${v.id}">${icon('check')}I've reached</button>`}
          ${pushOn ? `<button class="btn danger" data-cancel="${v.id}">Cancel</button>` : `<button class="btn soft" data-alert="${v.id}">${icon('bell')}Alerts</button>`}</div>
          ${pushOn ? '' : `<button class="link-btn" data-cancel="${v.id}">Cancel booking</button>`}` : ''}
        ${v.status === 'skipped' && !v.arrived ? `<div class="token-actions"><button class="btn" data-checkin="${v.id}">${icon('check')}I've reached – tell the doctor</button></div>` : ''}
      </div>`;
  }).join('');
}

async function checkIn(id) {
  const m = myTokens.find((x) => x.id === id); if (!m) return;
  try { const v = await api(`/api/tokens/${id}/checkin`, { method: 'POST', body: { key: m.key } }); tokenViews.set(v.id, v); renderMine(); toast(`Checked in for token #${v.number}`); } catch (err) { toast(err.message); }
}
$('#mineList').addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-travel]'); if (!sel) return;
  const id = Number(sel.dataset.travel); const m = myTokens.find((x) => x.id === id);
  store.set('travelMin', sel.value);
  try { await api(`/api/tokens/${id}/travel`, { method: 'POST', body: { key: m.key, minutes: Number(sel.value) || 0 } }); refreshMine(); } catch (err) { toast(err.message); }
});
$('#mineList').addEventListener('click', async (e) => {
  const ci = e.target.closest('[data-checkin]'); if (ci) { checkIn(Number(ci.dataset.checkin)); return; }
  const a = e.target.closest('[data-alert]'); const c = e.target.closest('[data-cancel]');
  if (a) enableAlerts(Number(a.dataset.alert));
  if (c && confirm('Cancel this token?')) {
    const id = Number(c.dataset.cancel); const m = myTokens.find((x) => x.id === id);
    try { await api(`/api/tokens/${id}/cancel`, { method: 'POST', body: { key: m.key } }); toast('Token cancelled'); refreshMine(); } catch (err) { toast(err.message); }
  }
});

$('#findForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#findErr').textContent = '';
  try {
    const t = await api('/api/find-token', { method: 'POST', body: { phone: $('#fPhone').value, number: $('#fNum').value } });
    saveToken(t); toast(`Found token #${t.number}`);
  } catch (err) { $('#findErr').textContent = err.message; }
});

// ---------- auto check-in by location (works while the app is open on screen) ----------
// Web apps can't track location in the background, so we check whenever the app is opened or brought to the
// front – including when the patient taps any of our notifications. Position is compared and then discarded.
let geoWatch = null; let geoInfo = {}; let lastGeoSend = 0;
const clinicOf = (doctorId) => { const d = doctors.find((x) => x.id === doctorId); return d && d.clinic_lat != null && d.clinic_lng != null ? d : null; };
const geoCandidates = () => [...tokenViews.values()].filter((v) => v.date === config.today && ['waiting', 'skipped'].includes(v.status) && !v.arrived && clinicOf(v.doctorId));
async function geoPermission() { try { return (await navigator.permissions.query({ name: 'geolocation' })).state; } catch { return 'prompt'; } }
function distM(a, b, c, d) { const R = 6371000; const r = (x) => (x * Math.PI) / 180; const h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }
const fmtDist = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);

function geoCardHtml(v) {
  const d = clinicOf(v.doctorId);
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) && !navigator.standalone;
  const iosHint = ios ? `<div class="instr" style="background:#fff8eb;border-color:#fde3bf">${icon('bell')}<span><b>iPhone:</b> tap Share → <b>Add to Home Screen</b>, then open the app from there to get alerts while your phone is locked.</span></div>` : '';
  if (!d || !('geolocation' in navigator)) return iosHint;
  const g = geoInfo[v.id];
  if (store.get('geoOptIn', false) && geoWatch != null) {
    return `<div class="geo on">${icon('alarm')}<span>📍 Auto check-in is on${g ? ` · you're ~${fmtDist(g)} away` : ' · finding your location…'}<br><span class="muted small">Keep the app open when you reach, or tap any of our notifications.</span></span></div>${iosHint}`;
  }
  return `<button class="geo" data-geo="1">${icon('check')}<span><b>Auto check-in when I reach</b><br><span class="muted small">Uses your location only to see if you're at the clinic. Nothing is stored.</span></span></button>${iosHint}`;
}

async function onPos(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  for (const v of geoCandidates()) {
    const d = clinicOf(v.doctorId);
    const dist = distM(latitude, longitude, d.clinic_lat, d.clinic_lng);
    geoInfo[v.id] = dist;
    const inside = dist <= (d.geofence_m || 150) + Math.min(accuracy, 100) && accuracy <= 300;
    if (inside && Date.now() - lastGeoSend > 10_000) {
      lastGeoSend = Date.now();
      const m = myTokens.find((x) => x.id === v.id); if (!m) continue;
      try {
        const r = await api(`/api/tokens/${v.id}/geo-checkin`, { method: 'POST', body: { key: m.key, lat: latitude, lng: longitude, accuracy } });
        if (r.arrived) { toast(`📍 You're at the clinic – checked in for token #${v.number}`, 4000); if (navigator.vibrate) navigator.vibrate(200); await refreshMine(); }
      } catch { /* try again on next position */ }
    }
  }
  if (!geoCandidates().length) stopGeo();
  renderMine();
}
function onGeoErr(err) {
  if (err.code === 1) { store.set('geoOptIn', false); stopGeo(); toast('Location blocked – tap "I\'ve reached" when you arrive.', 4000); renderMine(); }
}
function startGeo() {
  if (geoWatch != null || !('geolocation' in navigator)) return;
  geoWatch = navigator.geolocation.watchPosition(onPos, onGeoErr, { enableHighAccuracy: true, maximumAge: 20_000, timeout: 30_000 });
}
function stopGeo() { if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch); geoWatch = null; }
async function geoTick() {
  if (document.hidden || !geoCandidates().length) { stopGeo(); return; }
  if (store.get('geoOptIn', false) && (await geoPermission()) !== 'denied') startGeo();
  renderMine();
}
document.addEventListener('visibilitychange', geoTick);
document.addEventListener('click', (e) => {
  if (!e.target.closest('[data-geo]')) return;
  store.set('geoOptIn', true);
  startGeo();                       // asks for permission (needs this tap on iPhone)
  renderMine();
});

// ---------- alerts (in-app + web push) ----------
let swReg = null;
async function registerSW() {
  if ('serviceWorker' in navigator) { try { swReg = await navigator.serviceWorker.register('/sw.js'); } catch { /* not supported */ } }
}
function urlB64ToUint8Array(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function enableAlerts(tokenId) {
  if (!('Notification' in window)) { toast('This browser does not support notifications. Keep this page open for in-app alerts.'); return; }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') { toast('Alerts blocked. You will still see alerts while this page is open.'); return; }
  try {
    if (!swReg) await registerSW();
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(config.vapidPublicKey) });
    const ids = tokenId ? [tokenId] : myTokens.map((m) => m.id);
    for (const id of ids) {
      const m = myTokens.find((x) => x.id === id);
      if (m) await api(`/api/tokens/${id}/push`, { method: 'POST', body: { key: m.key, subscription: sub.toJSON() } });
    }
    toast('Alerts on – we will notify you before your turn');
  } catch (e) { toast('Push not available here (iPhone: add to Home Screen first). In-app alerts still work.'); }
  renderMine();
}

$('#bellBtn').addEventListener('click', () => {
  if (!myTokens.length) { toast('Book a token first, then turn on alerts'); showTab('book'); return; }
  enableAlerts();
});

socket.on('alert', (a) => {
  const b = $('#alertBanner');
  b.innerHTML = `${esc(a.title)}<div style="font-weight:400;margin-top:4px">${esc(a.body)}</div>`;
  b.classList.remove('hidden');
  b.style.background = { your_turn: 'var(--ok)', leave: 'var(--bad)', missed: 'var(--bad)', time_changed: '#1d4ed8', leave_now: '#7c3aed' }[a.type] || 'var(--warn)';
  refreshMine();
  setTimeout(() => b.classList.add('hidden'), 15000);
  b.onclick = () => b.classList.add('hidden');
  beep();
  if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
  if (document.hidden && Notification.permission === 'granted' && swReg) swReg.showNotification(a.title, { body: a.body, tag: `tok-${a.tokenId}-${a.type}` });
});

// ---------- assistant ----------
chatWidget({
  msgsEl: $('#chatMsgs'), formEl: $('#chatForm'), inputEl: $('#chatInput'), chipsEl: $('#tab-chat .chips'),
  greeting: 'Namaste! 👋 Main aapka token status bata sakta hoon, naya token book kar sakta hoon, ya timings bata sakta hoon.',
  send: async (messages) => {
    const r = await api('/api/assistant', { method: 'POST', body: { messages, myTokens } });
    for (const a of r.actions || []) {
      if (a.type === 'booked') saveToken(a.token);
      if (a.type === 'cancelled') refreshMine();
    }
    return r;
  },
});

// keep the "inside for X min" text and ETAs fresh
setInterval(() => { if (liveDoctorId) socket.emit('watch_doctor', liveDoctorId); }, 60_000);

init().catch((e) => toast(e.message));
watchDayChange(() => config.today);
