// Patient app – one screen, one main action. The smart parts (delays, pauses, exit-synced timing,
// auto check-in) run underneath; the patient only sees their time, one sentence and one button.
hydrateIcons();
applyStaticText();

const socket = io();
let config = {};
let doctors = [];
let myTokens = store.get('myTokens', []);          // [{id, key}]
const views = new Map();                             // id -> token view from the server
const sel = { doctorId: null, slot: null, travel: null, reason: '' };
let mode = null;                                     // null | 'book' (forced booking, e.g. for someone else)
let newPerson = false;
let watchedDoctor = null;
let lastSlots = [];

// ---------- simple, privacy-safe usage counters (no personal data) ----------
const track = (name) => { try { navigator.sendBeacon('/api/ev', new Blob([JSON.stringify({ e: name })], { type: 'application/json' })); } catch { /* ignore */ } };

const today = () => config.today;
const active = () => [...views.values()].filter((v) => v.date === today() && (['waiting', 'serving', 'skipped'].includes(v.status) || (v.status === 'cancelled' && v.cancelReason === 'leave')))
  .sort((a, b) => a.number - b.number);
const doctorById = (id) => doctors.find((d) => d.id === Number(id));
const lastPatient = () => store.get('lastPatient', null);   // { name, phone, travel }

// ---------- start ----------
async function init() {
  config = await api('/api/config');
  $('#clinicName').textContent = config.clinicName;
  document.title = config.clinicName;
  doctors = await api('/api/doctors');
  const params = new URLSearchParams(location.search);

  // opened from a WhatsApp / SMS link: ?t=<id>.<key>
  const link = params.get('t');
  if (link && link.includes('.')) {
    const [id, key] = link.split('.');
    try { const v = await api(`/api/tokens/${id}?key=${encodeURIComponent(key)}`); remember({ ...v, accessKey: key }); track('link_open'); } catch { /* old link */ }
  }
  myTokens.forEach((m) => socket.emit('watch_token', m));
  await refreshMine();

  // scanned the reception QR: ?checkin=<doctorId>
  const ci = params.get('checkin');
  if (ci) {
    for (const v of active().filter((x) => String(x.doctorId) === ci && !x.arrived)) await checkIn(v.id, 'qr_checkin');
  }
  if (link || ci || params.get('token')) history.replaceState(null, '', '/');

  render();
  registerSW();
  track('open_app');
}

// ---------- which screen ----------
function render() {
  const visits = active();
  const showVisit = visits.length && mode !== 'book';
  $('#visitView').classList.toggle('hidden', !showVisit);
  $('#bookView').classList.toggle('hidden', showVisit);
  if (showVisit) { renderVisits(visits); track('view_visit'); } else { renderBook(); track('view_book'); }
  watchDoctorFor(showVisit ? visits[0].doctorId : sel.doctorId || doctors[0]?.id);
  geoTick();
}

// ---------- the visit card ----------
function statusOf(v) {
  if (v.status === 'serving') return { cls: 'go', text: t('sYourTurn') };
  if (v.status === 'skipped') return { cls: 'warn', text: t('sMissed') };
  if (v.status === 'cancelled') return { cls: 'bad', text: v.cancelReason === 'leave' ? t('sLeaveDay') : t('sCancelled') };
  const e = v.eta;
  if (v.arrived) return { cls: 'ok', text: t('sHere') };
  if (!e) return { cls: '', text: '' };
  if (v.leaveSent || e.ahead === 0) return { cls: 'go', text: t('sComeNow') };
  if (v.travelMin) {
    if (v.leaveHold) return { cls: '', text: t('sRelax') };
    if (v.leaveByAt && new Date(v.leaveByAt) > new Date(Date.now() + 5 * 60000)) return { cls: '', text: t('sLeaveBy', v.leaveByText) };
    return { cls: 'go', text: t('sComeNow') };
  }
  return { cls: '', text: t('sReachBy', v.arriveByText) };
}

const pushOn = () => 'Notification' in window && Notification.permission === 'granted';
const isIosBrowser = () => /iphone|ipad|ipod/i.test(navigator.userAgent) && !navigator.standalone;
function needsSetup(v) {
  if (v.status !== 'waiting' || v.arrived) return false;
  const geoWanted = doctorById(v.doctorId)?.clinic_lat != null && 'geolocation' in navigator && !store.get('geoOptIn', false);
  if (store.get('setupAsked', false)) return false;      // asked once – don't nag
  return !pushOn() || geoWanted;
}

function renderVisits(visits) {
  $('#visitView').innerHTML = visits.map((v) => {
    const st = statusOf(v);
    const e = v.eta;
    const canCheckIn = ['waiting', 'skipped'].includes(v.status) && !v.arrived;
    const timeText = v.status === 'serving' ? '🔔' : e ? esc(e.etaText) : '–';
    return `
      <article class="v-card ${st.cls}">
        <p class="v-label">${t('yourTime')} · ${esc(v.doctorName)}</p>
        <div class="v-time">${timeText}</div>
        <p class="v-status">${esc(st.text)}</p>
        ${v.status === 'waiting' && e ? `<p class="v-sub">${esc(t('before', e.ahead))} · ${esc(t('token', v.number))}</p>` : `<p class="v-sub">${esc(t('token', v.number))}</p>`}
        ${canCheckIn ? `<button class="s-btn" data-checkin="${v.id}">${esc(t('imHere'))}</button>` : ''}
        ${v.arrived && v.status === 'waiting' ? `<div class="s-btn done">${esc(t('checkedIn'))}</div>` : ''}
        ${needsSetup(v) ? `<div class="setup">
            <b>🔔 ${esc(t('setupTitle'))}</b><p>${esc(t('setupText'))}</p>
            ${isIosBrowser() ? `<p class="muted">${esc(t('setupIos'))}</p>` : `<button class="s-btn soft" data-setup="1">${esc(t('setupBtn'))}</button>`}
          </div>` : ''}
        ${v.status === 'waiting' ? `<div class="v-links">
            ${v.instructions && !v.arrived ? `<button data-bring="${v.id}">📋 ${esc(t('bring'))}</button>` : ''}
            <button data-cancel="${v.id}">${esc(t('cancel'))}</button>
          </div>
          <p class="v-bring hidden" id="bring-${v.id}">${esc(v.instructions || '')}</p>` : ''}
      </article>`;
  }).join('') + `<button class="s-link" id="anotherBtn">+ ${esc(t('another'))}</button>`;
}

$('#visitView').addEventListener('click', async (e) => {
  const ci = e.target.closest('[data-checkin]'); const cx = e.target.closest('[data-cancel]');
  const br = e.target.closest('[data-bring]'); const su = e.target.closest('[data-setup]');
  if (ci) { ci.disabled = true; await checkIn(Number(ci.dataset.checkin), 'checkin_tap'); }
  if (br) $(`#bring-${br.dataset.bring}`).classList.toggle('hidden');
  if (su) await setupAlerts();
  if (cx && confirm(t('cancelQ'))) {
    const id = Number(cx.dataset.cancel); const m = myTokens.find((x) => x.id === id);
    try { await api(`/api/tokens/${id}/cancel`, { method: 'POST', body: { key: m.key } }); toast(t('cancelledToast')); track('cancel'); await refreshMine(); render(); } catch (err) { toast(err.message); }
  }
  if (e.target.closest('#anotherBtn')) { mode = 'book'; newPerson = true; render(); window.scrollTo(0, 0); }
});

// ---------- booking ----------
function renderBook() {
  // doctor: hidden when there is only one
  if (!sel.doctorId || !doctorById(sel.doctorId)) sel.doctorId = doctors[0]?.id;
  $('#doctorPick').innerHTML = doctors.length > 1 ? `<div class="s-docs">${doctors.map((d) => `
      <button class="s-doc ${d.id === Number(sel.doctorId) ? 'sel' : ''}" data-doc="${d.id}"><span>${d.specialty_info.emoji}</span><b>${esc(d.name)}</b><small>${esc(d.specialty || d.specialty_info.label)}</small></button>`).join('')}</div>`
    : `<p class="s-onedoc">${doctors[0] ? `${doctors[0].specialty_info.emoji} <b>${esc(doctors[0].name)}</b> · ${esc(doctors[0].specialty || doctors[0].specialty_info.label)}` : ''}</p>`;
  if (mode === 'book' && active().length) $('#doctorPick').insertAdjacentHTML('afterbegin', `<button class="s-link" id="backBtn" style="margin:0 0 8px">← ${esc(t('yourTime'))}</button>`);

  const lp = lastPatient();
  const quick = lp && !newPerson;
  $('#quickBook').classList.toggle('hidden', !quick);
  $('#bookForm').classList.toggle('hidden', quick);
  if (!quick) {
    if (newPerson && lp) { $('#bName').value = ''; $('#bPhone').value = lp.phone; }
    if (sel.travel == null && lp) sel.travel = lp.travel;
    $('#travelChips').innerHTML = [5, 10, 20, 30, 45, 60].map((m) => `<button type="button" class="s-chip ${sel.travel === m ? 'sel' : ''}" data-travel="${m}">${esc(m === 60 ? t('minPlus') : t('min', m))}</button>`).join('');
    const reasons = doctorById(sel.doctorId)?.specialty_info.reasons || [];
    $('#reasonChips').innerHTML = reasons.map((r) => `<button type="button" class="s-chip small ${sel.reason === r ? 'sel' : ''}" data-reason="${esc(r)}">${esc(r)}</button>`).join('');
  }
  loadSlots();
}

async function loadSlots() {
  const st = $('#bookState'); const body = $('#bookBody');
  st.innerHTML = ''; body.classList.remove('hidden');
  $('#slots').innerHTML = '<p class="muted">…</p>';
  try {
    const r = await api(`/api/doctors/${sel.doctorId}/slots`);
    const visible = r.slots.filter((x) => !x.past);
    const closed = (msg) => { st.innerHTML = `<div class="s-note">${esc(msg)}</div>`; body.classList.add('hidden'); };
    if (r.onLeave) return closed(t('closedLeave'));
    if (!r.works) return closed(t('closedDay'));
    if (r.sessionOver || !visible.length) return closed(t('closedOver'));
    if (!visible.some((x) => x.available)) return closed(t('closedFull'));
    lastSlots = visible;
    if (!visible.some((x) => x.start === sel.slot && x.available)) sel.slot = visible.find((x) => x.available).start;
    // fewer choices first: the next 4 open times; the rest behind "More times"
    const open = visible.filter((x) => x.available);
    const selIdx = open.findIndex((x) => x.start === sel.slot);
    const shown = showAllSlots ? visible : open.slice(0, Math.max(4, selIdx + 1));
    $('#slots').innerHTML = shown.map((x) => `
      <button type="button" class="s-slot ${x.available ? '' : 'full'} ${x.start === sel.slot ? 'sel' : ''}" data-slot="${x.start}" ${x.available ? '' : 'disabled'}>
        <b>${esc(shortRange(x.start, x.end))}</b><small>${esc(x.available ? t('left', x.left) : t('full'))}</small></button>`).join('')
      + (!showAllSlots && open.length > shown.length ? `<button type="button" class="s-slot more" id="moreSlots"><b>${esc(t('moreTimes'))}</b><small>+${open.length - shown.length}</small></button>` : '');
    renderBookButton();
  } catch (e) { $('#slots').innerHTML = `<p class="error big">${esc(e.message)}</p>`; }
}

// "10:00"+"11:00" -> "10 – 11 AM", "10:30"+"11:00" -> "10:30 – 11 AM"
function shortRange(a, b) {
  const p = (hm) => { let [h, m] = hm.split(':').map(Number); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return { txt: m ? `${h}:${String(m).padStart(2, '0')}` : `${h}`, ap }; };
  const x = p(a); const y = p(b);
  return x.ap === y.ap ? `${x.txt} – ${y.txt} ${y.ap}` : `${x.txt} ${x.ap} – ${y.txt} ${y.ap}`;
}
let showAllSlots = false;
function slotLabel() { const x = lastSlots.find((s) => s.start === sel.slot); return x ? shortRange(x.start, x.end) : ''; }
function renderBookButton() {
  const lp = lastPatient();
  if (lp && !newPerson) {
    $('#quickBook').innerHTML = `
      <div class="s-who"><span>${esc(t('bookFor'))}: <b>${esc(lp.name)}</b> · ${esc(lp.phone.replace(/(\d{5})(\d{5})/, '$1 $2'))}</span><button type="button" id="changeWho">${esc(t('change'))}</button></div>
      <button class="s-btn" id="quickBtn">${esc(t('bookSlot', slotLabel()))}</button>
      <div class="error big" id="quickErr"></div>`;
  }
  $('#bookBtn').textContent = t('bookSlot', slotLabel());
}

$('#bookView').addEventListener('click', async (e) => {
  const doc = e.target.closest('[data-doc]'); const sl = e.target.closest('[data-slot]');
  const tr = e.target.closest('[data-travel]'); const rs = e.target.closest('[data-reason]');
  if (doc) { sel.doctorId = Number(doc.dataset.doc); sel.slot = null; renderBook(); }
  if (sl && !sl.disabled) { sel.slot = sl.dataset.slot; $$('.s-slot').forEach((b) => b.classList.toggle('sel', b === sl)); renderBookButton(); }
  if (tr) { sel.travel = Number(tr.dataset.travel); $$('[data-travel]').forEach((b) => b.classList.toggle('sel', b === tr)); }
  if (rs) { sel.reason = sel.reason === rs.dataset.reason ? '' : rs.dataset.reason; $$('[data-reason]').forEach((b) => b.classList.toggle('sel', b.dataset.reason === sel.reason)); }
  if (e.target.closest('#changeWho')) { newPerson = true; renderBook(); }
  if (e.target.closest('#moreSlots')) { showAllSlots = true; loadSlots(); }
  if (e.target.closest('#backBtn')) { mode = null; newPerson = false; render(); }
  if (e.target.closest('#quickBtn')) {
    const lp = lastPatient(); const btn = $('#quickBtn'); btn.disabled = true;
    try { await doBook({ name: lp.name, phone: lp.phone, travelMin: lp.travel }); track('book_quick'); }
    catch (err) { $('#quickErr').textContent = err.message; btn.disabled = false; track('book_fail'); }
  }
});

$('#bookForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#bookErr').textContent = '';
  $('#bookBtn').disabled = true;
  try {
    await doBook({ name: $('#bName').value, phone: $('#bPhone').value, travelMin: sel.travel, reason: sel.reason });
    track('book_form');
  } catch (err) { $('#bookErr').textContent = err.message; track('book_fail'); }
  finally { $('#bookBtn').disabled = false; }
});
$('#bookForm').addEventListener('input', () => { $('#bookErr').textContent = ''; });

async function doBook({ name, phone, travelMin, reason = '' }) {
  const v = await api('/api/book', { method: 'POST', body: { doctorId: Number(sel.doctorId), slot: sel.slot, name, phone, travelMin: travelMin || null, reason } });
  store.set('lastPatient', { name: v.patientName, phone: v.phone || String(phone).replace(/\D/g, '').slice(-10), travel: travelMin || null });
  remember(v);
  mode = null; newPerson = false; sel.reason = '';
  $('#bookForm').reset();
  toast(t('booked', v.number), 3500);
  render();
  window.scrollTo(0, 0);
}

// ---------- my tokens ----------
function remember(v) {
  if (!myTokens.some((m) => m.id === v.id)) myTokens.push({ id: v.id, key: v.accessKey });
  store.set('myTokens', myTokens);
  views.set(v.id, v);
  socket.emit('watch_token', { id: v.id, key: v.accessKey });
}

async function refreshMine() {
  const keep = [];
  for (const m of myTokens) {
    try {
      const v = await api(`/api/tokens/${m.id}?key=${encodeURIComponent(m.key)}`);
      if (v.date < today()) continue;                  // yesterday's visits are forgotten
      views.set(v.id, v); keep.push(m);
    } catch (e) { if (e.status !== 403 && e.status !== 404) keep.push(m); }
  }
  myTokens = keep; store.set('myTokens', myTokens);
}

async function checkIn(id, how) {
  const m = myTokens.find((x) => x.id === id); if (!m) return;
  try {
    const v = await api(`/api/tokens/${id}/checkin`, { method: 'POST', body: { key: m.key } });
    views.set(v.id, v); toast(t('checkedToast')); if (navigator.vibrate) navigator.vibrate(120); track(how);
    render();
  } catch (err) { toast(err.message); }
}

socket.on('token', (v) => {
  const had = views.get(v.id);
  views.set(v.id, v);
  if (!$('#visitView').classList.contains('hidden')) renderVisits(active());
  else if (had && had.status !== v.status) render();
});

// ---------- "Now: Token 12" strip ----------
function watchDoctorFor(id) {
  if (!id) return;
  watchedDoctor = Number(id);
  socket.emit('watch_doctor', watchedDoctor);
}
socket.on('state', (s) => {
  if (s.doctor.id !== watchedDoctor) return;
  const strip = $('#nowStrip');
  if (s.doctor.on_leave) { strip.classList.add('hidden'); return; }
  strip.textContent = s.current ? t('now', s.current.number, s.doctor.name) : t('nowNone', s.doctor.name);
  strip.classList.remove('hidden');
});
socket.on('connect', () => { if (watchedDoctor) socket.emit('watch_doctor', watchedDoctor); myTokens.forEach((m) => socket.emit('watch_token', m)); });
setInterval(() => { if (watchedDoctor) socket.emit('watch_doctor', watchedDoctor); }, 60_000);

// ---------- one-tap setup: alerts + auto check-in ----------
let swReg = null;
async function registerSW() { if ('serviceWorker' in navigator) { try { swReg = await navigator.serviceWorker.register('/sw.js'); } catch { /* not supported */ } } }
function urlB64ToUint8Array(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function setupAlerts() {
  // 1) location for auto check-in (quietly; if refused, the "I'm at the clinic" button still works)
  if ('geolocation' in navigator && doctors.some((d) => d.clinic_lat != null)) { store.set('geoOptIn', true); startGeo(); }
  // 2) notifications (works with the app closed)
  if ('Notification' in window) {
    try {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        if (!swReg) await registerSW();
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(config.vapidPublicKey) });
        for (const m of myTokens) await api(`/api/tokens/${m.id}/push`, { method: 'POST', body: { key: m.key, subscription: sub.toJSON() } }).catch(() => {});
      }
    } catch { /* push not available here; in-app alerts still work */ }
  }
  store.set('setupAsked', true);
  track('setup_on');
  render();
}
// new bookings on a phone that already allowed notifications: subscribe them silently
async function autoSubscribe() {
  if (!pushOn() || !('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription(); if (!sub) return;
    for (const m of myTokens) await api(`/api/tokens/${m.id}/push`, { method: 'POST', body: { key: m.key, subscription: sub.toJSON() } }).catch(() => {});
  } catch { /* ignore */ }
}

// ---------- auto check-in by location (quiet; only while the app is open) ----------
let geoWatch = null; let lastGeoSend = 0;
const geoCandidates = () => active().filter((v) => ['waiting', 'skipped'].includes(v.status) && !v.arrived && doctorById(v.doctorId)?.clinic_lat != null);
function distM(a, b, c, d) { const R = 6371000; const r = (x) => (x * Math.PI) / 180; const h = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); }
async function onPos(pos) {
  const { latitude, longitude, accuracy } = pos.coords;
  for (const v of geoCandidates()) {
    const d = doctorById(v.doctorId);
    const inside = distM(latitude, longitude, d.clinic_lat, d.clinic_lng) <= (d.geofence_m || 150) + Math.min(accuracy, 100) && accuracy <= 300;
    if (!inside || Date.now() - lastGeoSend < 10_000) continue;
    lastGeoSend = Date.now();
    const m = myTokens.find((x) => x.id === v.id); if (!m) continue;
    try {
      const r = await api(`/api/tokens/${v.id}/geo-checkin`, { method: 'POST', body: { key: m.key, lat: latitude, lng: longitude, accuracy } });
      if (r.arrived) { toast(t('checkedToast'), 3500); if (navigator.vibrate) navigator.vibrate(200); track('auto_checkin'); await refreshMine(); render(); }
    } catch { /* try again on the next position */ }
  }
  if (!geoCandidates().length) stopGeo();
}
function startGeo() { if (geoWatch == null && 'geolocation' in navigator) geoWatch = navigator.geolocation.watchPosition(onPos, (err) => { if (err.code === 1) { store.set('geoOptIn', false); stopGeo(); } }, { enableHighAccuracy: true, maximumAge: 20_000, timeout: 30_000 }); }
function stopGeo() { if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch); geoWatch = null; }
function geoTick() { if (!document.hidden && store.get('geoOptIn', false) && geoCandidates().length) startGeo(); else stopGeo(); }
document.addEventListener('visibilitychange', async () => { if (!document.hidden) { await refreshMine(); render(); } else geoTick(); });

// ---------- live alert while the app is open ----------
socket.on('alert', (a) => {
  const b = $('#alertBanner');
  b.innerHTML = `${esc(a.title)}<div style="font-weight:400;margin-top:4px">${esc(a.body)}</div>`;
  b.classList.remove('hidden');
  b.style.background = { your_turn: 'var(--ok)', leave: 'var(--bad)', missed: 'var(--bad)' }[a.type] || 'var(--brand)';
  setTimeout(() => b.classList.add('hidden'), 15000);
  b.onclick = () => b.classList.add('hidden');
  beep(); if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
  refreshMine().then(render);
});

// ---------- language ----------
$('#langBtn').addEventListener('click', () => {
  LANG = LANG === 'hi' ? 'en' : 'hi'; store.set('lang', LANG); applyStaticText(); track('lang_switch');
  helpChips(); render();
});

// ---------- help ----------
function helpChips() { $('#helpChips').innerHTML = t('helpQ').map((q) => `<button class="s-chip small chip">${esc(q)}</button>`).join(''); }
helpChips();
let chatStarted = false;
$('#helpBtn').addEventListener('click', () => {
  $('#helpDlg').showModal(); track('help_open');
  if (!chatStarted) { chatStarted = true; const m = document.createElement('div'); m.className = 'msg assistant'; m.textContent = t('greet'); $('#chatMsgs').appendChild(m); }
});
document.addEventListener('click', (e) => { const c = e.target.closest('[data-close]'); if (c) document.getElementById(c.dataset.close).close(); });
chatWidget({
  msgsEl: $('#chatMsgs'), formEl: $('#chatForm'), inputEl: $('#chatInput'), chipsEl: $('#helpChips'),
  send: async (messages) => {
    const r = await api('/api/assistant', { method: 'POST', body: { messages, myTokens } });
    if ((r.actions || []).length) {
      for (const a of r.actions) if (a.type === 'booked') remember(a.token);
      await refreshMine(); render();
    }
    return r;
  },
});
$('#findForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#findErr').textContent = '';
  try {
    const v = await api('/api/find-token', { method: 'POST', body: { phone: $('#fPhone').value, number: $('#fNum').value } });
    remember(v); $('#helpDlg').close(); render();
  } catch (err) { $('#findErr').textContent = err.message; }
});

init().then(autoSubscribe).catch((e) => toast(e.message));
watchDayChange(() => config.today);
