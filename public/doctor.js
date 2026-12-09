// Doctor dashboard
hydrateIcons();
$('#docInitials').innerHTML = icon('user');
$('#aiBadge').innerHTML = AI_BADGE;
$('#orb').innerHTML = AI_BADGE;
$('#stethoSlot').innerHTML = STETHOSCOPE;

const socket = io();
let session = store.get('docSession', null);
let me = null;
let config = {};
let data = null;           // last /queue response
let view = 'waiting';      // waiting | skipped | done | all | stats | settings
let viewDate = null;
let search = '';

const initials = (name) => String(name || '?').replace(/^dr\.?\s*/i, '').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';
const avClass = (name) => `av-${[...String(name)].reduce((a, c) => a + c.charCodeAt(0), 0) % 6}`;
const longDate = (date) => new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const shortDate = (date) => { const [y, m, d] = date.split('-'); return `${m}/${d}/${y}`; };

async function init() {
  config = await api('/api/config');
  $$('.clinicName').forEach((el) => { el.textContent = config.clinicName; });
  if (!config.aiEnabled) $('#aiPill').textContent = 'Basic';
  viewDate = config.today;
  if (session) {
    try { me = await api('/api/doctor/me', { auth: session }); return startDash(); } catch { session = null; store.del('docSession'); }
  }
  const docs = await api('/api/doctors');
  $('#loginDoctor').innerHTML = docs.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
  $('#loginView').classList.remove('hidden');
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#loginErr').textContent = '';
  try {
    const r = await api('/api/doctor/login', { method: 'POST', body: { doctorId: Number($('#loginDoctor').value), pin: $('#loginPin').value } });
    session = r.session; me = r.doctor; store.set('docSession', session);
    $('#loginView').classList.add('hidden'); startDash();
  } catch (err) { $('#loginErr').textContent = err.message; }
});
$('#logoutBtn').addEventListener('click', () => { store.del('docSession'); location.reload(); });

function startDash() {
  if (me.must_change_pin) { $('#loginView').classList.add('hidden'); askNewPin(); return; }
  $('#dashView').classList.remove('hidden');
  $('#tvLink').href = $('#tvLink2').href = `/display.html?doctor=${me.id}`;
  $('#qrLink').href = `/qr.html?doctor=${me.id}`;
  setDate(viewDate);
  socket.emit('watch_doctor', me.id);
  load();
  loadNotifs();
}

const dapi = (path, opts = {}) => api(`/api/doctor${path}`, { ...opts, auth: session }).catch((e) => {
  if (e.status === 401) { store.del('docSession'); location.reload(); }
  if (e.status === 403 && /new PIN/i.test(e.message)) askNewPin();
  throw e;
});

// ---------- forced PIN change (default / weak PIN) ----------
function askNewPin() { if (!$('#pinDlg').open) { $('#pinForm').reset(); $('#pinErr').textContent = ''; $('#pinDlg').showModal(); } }
$('#pinDlg').addEventListener('cancel', (e) => e.preventDefault());           // can't Esc out of it
$('#pinLogout').addEventListener('click', () => { store.del('docSession'); location.reload(); });
$('#pinForm').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#pinErr').textContent = '';
  if ($('#pin1').value !== $('#pin2').value) { $('#pinErr').textContent = 'PINs do not match'; return; }
  try {
    await api('/api/doctor/settings', { method: 'PUT', body: { pin: $('#pin1').value }, auth: session });
    // the PIN change logged out every session (this one too): log in again with the new PIN
    const r = await api('/api/doctor/login', { method: 'POST', body: { doctorId: me.id, pin: $('#pin1').value } });
    session = r.session; me = r.doctor; store.set('docSession', session);
    $('#pinDlg').close(); toast('PIN updated'); startDash();
  } catch (err) { $('#pinErr').textContent = err.message; }
});
document.addEventListener('click', (e) => { const c = e.target.closest('[data-close]'); if (c) document.getElementById(c.dataset.close).close(); });

let loadTimer = null;
function scheduleLoad() { clearTimeout(loadTimer); loadTimer = setTimeout(() => { load(); loadNotifs(); }, 150); }
socket.on('state', (s) => { if (me && s.doctor.id === me.id) { me = { ...me, ...s.doctor }; scheduleLoad(); } });
socket.on('connect', () => { $('#livePill').style.opacity = 1; if (me) socket.emit('watch_doctor', me.id); });
socket.on('disconnect', () => { $('#livePill').style.opacity = 0.4; });

async function load() {
  data = await dapi(`/queue?date=${viewDate}`);
  render();
}

function setDate(date) {
  viewDate = date || config.today;
  $('#topDate').value = $('#viewDate').value = viewDate;
  $('#topDate').max = $('#viewDate').max = config.today;
  $('#dateText').textContent = `${viewDate === config.today ? 'Today' : 'History'}, ${longDate(viewDate)}`;
  $('#tableDate').textContent = shortDate(viewDate);
}
['#topDate', '#viewDate'].forEach((s) => $(s).addEventListener('change', (e) => { setDate(e.target.value); load(); }));

// ---------- render ----------
function render() {
  const s = data.state;
  me = { ...me, ...s.doctor };
  $('#docName').textContent = me.name;
  $('#statusLine').innerHTML = statusPill(me);
  $('#pauseBtn').innerHTML = me.status === 'paused' ? `${icon('play')}Resume` : `${icon('pause')}Pause`;
  $('#leaveBtn').classList.toggle('on', !!me.on_leave);
  $('#leaveText').textContent = me.on_leave ? 'On leave today' : 'On duty today';
  const p = me.pause;
  $('#pauseBanner').innerHTML = me.on_leave
    ? `<div class="pause-banner bad">${icon('calendar')}<span class="grow"><b>You are on leave today.</b> Bookings are closed and patients were informed.</span><button class="btn sm white" id="undoLeave">Back on duty</button></div>`
    : p ? `<div class="pause-banner">${icon('pause')}<span class="grow"><b>Paused: ${esc(p.note || 'Away')}</b> · ${p.untilText ? (p.minsLeft >= 0 ? `back by ${esc(p.untilText)} (${p.minsLeft} min left)` : `<span style="color:var(--bad)">${-p.minsLeft} min over ${esc(p.untilText)}</span> – times keep shifting`) : 'no return time set – times keep shifting'}</span>
        <button class="btn sm white" data-extend="10">+10 min</button><button class="btn sm" id="resumeBtn">${icon('play')}Resume</button></div>` : '';
  $('#navCount').textContent = s.counts.waiting;
  $('#tWait').textContent = data.tokens.filter((t) => t.status === 'waiting').length;

  const todayView = viewDate === config.today;
  const serving = todayView ? data.tokens.find((t) => t.status === 'serving') : null;
  $('#nowNumber').textContent = serving ? `#${serving.number}` : '–';

  const focused = document.activeElement;
  const typing = focused && focused.id === 'noteBox' && serving && focused.dataset.id === String(serving.id);
  if (!typing) {
    $('#nowPatient').innerHTML = serving ? `
      <h2>${esc(serving.patient_name)}${serving.age ? ` <small>• ${serving.age} yrs</small>` : ''}</h2>
      <div class="meta">
        <span class="pill">${esc(serving.source === 'app' ? 'App' : serving.source === 'walkin' ? 'Walk-in' : 'AI')}</span>
        ${serving.phone ? `<span>${icon('phone')} ${esc(serving.phone)}</span><a href="#" data-hist="${esc(serving.phone)}">History</a>` : ''}
      </div>
      ${serving.reason ? `<div style="font-size:14px"><b>Reason:</b> ${esc(serving.reason)}</div>` : ''}
      <div class="note-box">${icon('pencil')}<textarea id="noteBox" rows="1" placeholder="Quick notes (auto-saved)" data-id="${serving.id}">${esc(serving.notes || '')}</textarea></div>`
      : `<h2 style="color:var(--muted);font-weight:600">${todayView ? (s.counts.waiting ? 'Ready for the next patient' : 'No patients waiting') : `Bookings for ${esc(fmtDate(viewDate))}`}</h2>
         <p class="muted" style="margin:6px 0 0">${todayView ? (s.counts.waiting ? `Press <b>Call Next</b> to call token #${s.nextNumbers[0]}.` : 'New bookings will appear here live.') : 'Switch the date back to today to run the queue.'}</p>`;
  }
  updateTimer();
  $('#nextBtn').disabled = !todayView || me.on_leave || (!s.counts.waiting && !serving);
  $('#pauseBtn').disabled = !todayView || me.on_leave;
  const behind = todayView && s.delayMin ? s.delayMin : 0;
  $('#nowTimer').insertAdjacentHTML('afterend', '');
  $('#behind')?.remove();
  if (todayView && s.counts.waiting && !me.on_leave) $('#nowTimer').insertAdjacentHTML('afterend', behind >= 5 ? `<div class="behind" id="behind">${icon('alarm')}${behind} min behind</div>` : behind <= -5 ? `<div class="behind ok" id="behind">${icon('check')}${-behind} min ahead</div>` : `<div class="behind ok" id="behind">${icon('check')}On time</div>`);
  $('#doneBtn').disabled = !serving; $('#skipBtn').disabled = !serving;

  $('#sWaiting').textContent = s.counts.waiting;
  $('#sDone').textContent = s.counts.done;
  $('#sAvg').textContent = `${data.avg} min`;
  $('#sFinish').textContent = data.finishText;
  $('#sCap').textContent = `${s.counts.total - s.counts.cancelled}/${s.capacity}`;
  renderPanel();
}

function updateTimer() {
  const serving = data && viewDate === config.today && data.tokens.find((t) => t.status === 'serving');
  if (!serving) { $('#nowTimer').textContent = ''; return; }
  const m = (Date.now() - new Date(serving.called_at.replace(' ', 'T'))) / 60000;
  $('#nowTimer').textContent = `${Math.floor(m)} min inside`;
  $('#nowTimer').style.color = m > data.avg * 1.5 ? 'var(--warn)' : '';
}
setInterval(updateTimer, 15000);

const STATUS_PILL = { waiting: 'ok', serving: 'blue', done: 'grey', skipped: 'warn', cancelled: 'bad' };
const SOURCE = { app: 'App', walkin: 'Walk-in', ai: 'AI', whatsapp: 'WhatsApp' };

function row(t) {
  const menu = [];
  if (t.phone) menu.push(`<button data-hist="${esc(t.phone)}">${icon('history')}Visit history</button>`);
  if (['skipped', 'cancelled'].includes(t.status) && viewDate === config.today) menu.push(`<button data-recall="${t.id}">${icon('undo')}Recall to front</button>`);
  if (['waiting', 'skipped'].includes(t.status) && viewDate === config.today) menu.push(t.arrived_at ? `<button data-arrived="${t.id}" data-on="0">${icon('x')}Mark not arrived</button>` : `<button data-arrived="${t.id}" data-on="1">${icon('check')}Mark arrived</button>`);
  if (t.status === 'waiting') menu.push(`<button data-cancel="${t.id}" style="color:var(--bad)">${icon('x')}Cancel token</button>`);
  return `<tr class="${t.status}">
    <td class="tok">#${t.number}${t.slot_start ? `<div class="sub" style="font-weight:500">${esc(t.slot_start)}</div>` : ''}</td>
    <td><div class="pt"><div class="avatar ${avClass(t.patient_name)}">${esc(initials(t.patient_name))}</div>
      <div><div style="font-weight:600">${esc(t.patient_name)}${t.age ? ` <span class="sub">${t.age}y</span>` : ''}</div><div class="sub">${esc(t.reason || '—')}</div></div></div></td>
    <td>${t.phone ? `${esc(t.phone)}<br><a href="#" data-hist="${esc(t.phone)}" class="small">History</a>` : '<span class="muted">—</span>'}</td>
    <td><span class="pill ${STATUS_PILL[t.status] || ''}">${esc(t.status[0].toUpperCase() + t.status.slice(1))}</span> <span class="sub">${esc(SOURCE[t.source] || t.source)}</span>
      ${['waiting', 'skipped'].includes(t.status) ? `<div style="margin-top:4px">${t.arrived_at ? `<span class="arr yes">${icon('check')}Arrived ${esc(t.arrived_at.slice(11, 16))}</span>` : `<span class="arr no">Not here${t.travel_min ? ` · ${t.travel_min}m away` : ''}</span>`}${t.bumps ? ` <span class="arr late">Late ×${t.bumps}</span>` : ''}</div>` : ''}</td>
    <td>${t.eta ? `<b>${esc(t.eta.etaText)}</b><div class="sub">${t.eta.ahead} ahead</div>` : t.done_at ? `<span class="sub">done ${esc(t.done_at.slice(11, 16))}</span>` : '<span class="muted">—</span>'}</td>
    <td style="white-space:nowrap">${t.status === 'waiting' ? `<button class="btn danger sm" data-cancel="${t.id}">Cancel</button>` : ['skipped', 'cancelled'].includes(t.status) && viewDate === config.today ? `<button class="btn soft sm" data-recall="${t.id}">Recall</button>` : ''}
      ${menu.length ? `<span class="row-more"><button class="icon-btn" data-rowmenu>${icon('moreH')}</button><div class="menu hidden">${menu.join('')}</div></span>` : ''}</td></tr>`;
}

function renderPanel() {
  const p = $('#panel');
  if (view === 'stats') return renderStats(p);
  if (view === 'settings') return renderSettings(p);
  const q = search.toLowerCase();
  const list = data.tokens.filter((t) => (view === 'all' || t.status === view) && (!q || t.patient_name.toLowerCase().includes(q) || (t.phone || '').includes(q)));
  p.innerHTML = list.length
    ? `<div style="overflow-x:auto"><table><thead><tr><th>#</th><th>Patient</th><th>Phone</th><th>Status</th><th>ETA</th><th>Actions</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>`
    : `<p class="muted" style="padding:14px 4px">No ${view === 'all' ? '' : view} tokens${q ? ' matching your search' : ''} for ${esc(fmtDate(viewDate))}.</p>`;
}

async function renderStats(p) {
  p.innerHTML = '<p class="muted">Loading…</p>';
  const rows = await dapi('/stats?days=14');
  if (!rows.length) { p.innerHTML = '<p class="muted" style="padding:14px 4px">No data yet.</p>'; return; }
  const max = Math.max(...rows.map((r) => r.total), 1);
  const tot = rows.reduce((a, r) => ({ done: a.done + r.done, total: a.total + r.total, walkins: a.walkins + r.walkins, skipped: a.skipped + r.skipped }), { done: 0, total: 0, walkins: 0, skipped: 0 });
  p.innerHTML = `
    <div class="tiles" style="grid-template-columns:repeat(4,1fr);margin-top:6px">
      <div class="tile blue"><b>${tot.done}</b><span>Seen (14 days)</span></div>
      <div class="tile pink"><b>${tot.total ? Math.round((tot.skipped / tot.total) * 100) : 0}%</b><span>No-show</span></div>
      <div class="tile orange"><b>${tot.walkins}</b><span>Walk-ins</span></div>
      <div class="tile purple"><b>${data.avg} min</b><span>Avg time now</span></div>
    </div>
    <div class="bars">${rows.map((r) => `<div style="height:${(r.total / max) * 100}%" title="${r.date}: ${r.done}/${r.total}"><span>${r.total}</span></div>`).join('')}</div>
    <div class="bar-labels">${rows.map((r) => `<span>${r.date.slice(8)}</span>`).join('')}</div>
    <div style="overflow-x:auto"><table style="margin-top:12px"><thead><tr><th>Date</th><th>Total</th><th>Seen</th><th>Skipped</th><th>Walk-in</th><th>Avg consult</th><th>Avg wait</th></tr></thead>
    <tbody>${rows.slice().reverse().map((r) => `<tr><td>${esc(fmtDate(r.date))}</td><td>${r.total}</td><td>${r.done}</td><td>${r.skipped}</td><td>${r.walkins}</td><td>${r.avg_min ?? '–'} min</td><td>${r.avg_wait_min ?? '–'} min</td></tr>`).join('')}</tbody></table></div>`;
}

let SPECIALTIES = null;
async function renderSettings(p) {
  if (!SPECIALTIES) SPECIALTIES = await api('/api/specialties');
  const f = (k, label, type = 'text', extra = '') => `<div><label>${label}</label><input name="${k}" type="${type}" value="${esc(me[k] ?? '')}" ${extra}></div>`;
  const cur = me.clinic_type || 'general';
  const preset = SPECIALTIES.find((x) => x.key === cur) || SPECIALTIES[0];
  p.innerHTML = `
    <form id="setForm" style="padding:4px 2px 14px">
      <h3 style="margin-top:6px">Clinic type</h3>
      <div class="type-grid" id="typeGrid">${SPECIALTIES.map((x) => `<button type="button" class="type-card ${x.key === cur ? 'sel' : ''}" data-type="${x.key}"><span class="em">${x.emoji}</span><b>${esc(x.label)}</b><small>${x.defaults.avg_default_min} min / patient</small></button>`).join('')}</div>
      <input type="hidden" name="clinic_type" value="${esc(cur)}">
      <p class="small muted" style="margin:8px 0 0">Clinic type sets the visit reasons patients can pick at booking, the "before you come" message and recommended timings.</p>
      <label>"Before you come" message (sent with every booking)</label>
      <textarea name="visit_instructions" rows="3" id="instrBox" placeholder="${esc(preset.instructions)}">${esc(me.visit_instructions || '')}</textarea>
      <p class="small muted" style="margin:4px 0 0">Leave empty to use the ${esc(preset.label)} default shown above in grey.</p>
      <div class="small" id="reasonPreview" style="margin-top:8px">Visit reasons: ${preset.reasons.map((r) => `<span class="pill grey" style="margin:2px">${esc(r)}</span>`).join('')}</div>
      <h3 style="margin-top:22px">Clinic location (auto check-in)</h3>
      <p class="small muted" style="margin:0">Patients who allow location are checked in automatically when they open the app within this distance of the clinic.</p>
      <div class="settings-grid">
        ${f('clinic_lat', 'Latitude', 'text', 'inputmode="decimal" placeholder="e.g. 28.613939"')}
        ${f('clinic_lng', 'Longitude', 'text', 'inputmode="decimal" placeholder="e.g. 77.209023"')}
        ${f('geofence_m', 'Check-in radius (metres)', 'number', 'min="50" max="1000" step="10"')}
        <div><label>&nbsp;</label><button type="button" class="btn soft block" id="useLoc">📍 Use this device's location</button></div>
      </div>
      <p class="small muted" style="margin:4px 0 0" id="locHint">Tip: press the button while you are inside the clinic. Leave empty to turn auto check-in off.</p>
      <h3 style="margin-top:22px">Timings &amp; queue</h3>
      <div class="settings-grid">
        ${f('name', 'Name')}${f('specialty', 'Specialty')}
        ${f('start_time', 'OPD start', 'time')}${f('end_time', 'OPD end', 'time')}
        ${f('break_start', 'Break start', 'time')}${f('break_end', 'Break end', 'time')}
        ${f('avg_default_min', 'Default min / patient', 'number', 'min="1" step="0.5"')}
        ${f('slot_min', 'Booking slot length (min)', 'number', 'min="5" step="5"')}
        ${f('delay_notify_min', 'Send new-time alert if time moves by (min)', 'number', 'min="3"')}
        <div><label>Smart call order</label><select name="smart_call"><option value="1" ${Number(me.smart_call ?? 1) ? 'selected' : ''}>On – call checked-in patients first</option><option value="0" ${Number(me.smart_call ?? 1) ? '' : 'selected'}>Off – strict token order</option></select></div>
        ${f('grace_shift', 'Late patient: move back by (patients)', 'number', 'min="1" max="10"')}
        ${f('grace_max', 'Late patient: max moves before skip', 'number', 'min="0" max="5"')}
        ${f('buffer_min', 'Buffer (min) – alert & arrive early', 'number', 'min="0"')}
        ${f('alert_ahead', 'Alert when N patients ahead', 'number', 'min="0"')}
        ${f('max_tokens', 'Max tokens/day (0 = auto)', 'number', 'min="0"')}
        ${f('work_days', 'Working days')}
        <div><label>New PIN (optional, 6–8 digits)</label><input name="pin" type="password" inputmode="numeric" maxlength="8" placeholder="leave blank" autocomplete="new-password"></div>
      </div>
      <p class="small muted">Each booking slot holds (slot length ÷ default min per patient) tokens, and token numbers follow slot order. Average time is learned automatically from real consultations (last 14 days). The default is used until there are enough samples.</p>
      <div class="error" id="setErr"></div>
      <button class="btn" style="margin-top:6px">Save settings</button>
    </form>`;
  $('#useLoc').addEventListener('click', () => {
    if (!navigator.geolocation) { toast('Location not available on this device'); return; }
    $('#locHint').textContent = 'Getting location…';
    navigator.geolocation.getCurrentPosition((pos) => {
      $('#setForm [name=clinic_lat]').value = pos.coords.latitude.toFixed(6);
      $('#setForm [name=clinic_lng]').value = pos.coords.longitude.toFixed(6);
      $('#locHint').textContent = `Location set (accuracy ~${Math.round(pos.coords.accuracy)} m). Press Save settings.`;
    }, (err) => { $('#locHint').textContent = `Could not get location: ${err.message}`; }, { enableHighAccuracy: true, timeout: 20000 });
  });
  $('#typeGrid').addEventListener('click', (e) => {
    const b = e.target.closest('.type-card'); if (!b || b.classList.contains('sel')) return;
    const x = SPECIALTIES.find((y) => y.key === b.dataset.type);
    $$('.type-card').forEach((c) => c.classList.toggle('sel', c === b));
    $('#setForm [name=clinic_type]').value = x.key;
    $('#instrBox').placeholder = x.instructions;
    $('#reasonPreview').innerHTML = `Visit reasons: ${x.reasons.map((r) => `<span class="pill grey" style="margin:2px">${esc(r)}</span>`).join('')}`;
    if (confirm(`Use recommended timings for ${x.label}?\n\n• ${x.defaults.avg_default_min} min per patient\n• ${x.defaults.slot_min} min booking slots\n• ${x.defaults.buffer_min} min buffer\n\n(You can still change them before saving.)`)) {
      for (const [k, v] of Object.entries(x.defaults)) { const inp = $(`#setForm [name=${k}]`); if (inp) inp.value = v; }
    }
    if (!$('#setForm [name=specialty]').value || SPECIALTIES.some((y) => y.label === $('#setForm [name=specialty]').value)) $('#setForm [name=specialty]').value = x.label;
    toast('Clinic type changed – press Save settings');
  });
  $('#setForm').addEventListener('submit', async (e) => {
    e.preventDefault(); $('#setErr').textContent = '';
    const body = Object.fromEntries(new FormData(e.target).entries());
    if (!body.pin) delete body.pin;
    ['avg_default_min', 'slot_min', 'delay_notify_min', 'smart_call', 'grace_shift', 'grace_max', 'buffer_min', 'alert_ahead', 'max_tokens', 'geofence_m'].forEach((k) => { body[k] = Number(body[k]); });
    try {
      me = await dapi('/settings', { method: 'PUT', body });
      if (body.pin) { toast('PIN changed – please log in again'); store.del('docSession'); setTimeout(() => location.reload(), 1200); return; }
      toast('Settings saved'); load();
    } catch (err) { $('#setErr').textContent = err.message; }
  });
}

function setView(v) {
  view = v;
  $$('#subTabs .tab').forEach((x) => x.classList.toggle('active', x.dataset.v === v));
  renderPanel();
}

// ---------- sidebar navigation ----------
$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-nav]'); if (!b) return;
  $$('#nav button').forEach((x) => x.classList.toggle('active', x === b));
  const n = b.dataset.nav;
  if (n === 'dashboard') { if (viewDate !== config.today) { setDate(config.today); load(); } setView('waiting'); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (n === 'queue') { if (viewDate !== config.today) { setDate(config.today); load(); } setView('waiting'); }
  if (n === 'appointments') { if (viewDate !== config.today) { setDate(config.today); load().then(() => setView('all')); } else setView('all'); }
  if (n === 'patients') setView('all');
  if (n === 'reports') setView('stats');
  if (n === 'settings') setView('settings');
  $('#tableCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
function addDaysStr(date, n) { const d = new Date(`${date}T00:00:00`); d.setDate(d.getDate() + n); return d.toLocaleDateString('en-CA'); }
$('#tryAi').addEventListener('click', () => { $('#aiPanel').scrollIntoView({ behavior: 'smooth' }); $('#chatInput').focus(); });

// ---------- actions ----------
// One action at a time: a second click while the first is still running is ignored.
let busy = false;
async function act(path, body) {
  if (busy) return;
  busy = true;
  const btns = ['#nextBtn', '#doneBtn', '#skipBtn', '#pauseBtn'].map((x) => $(x)).filter(Boolean);
  const prev = btns.map((b) => b.disabled);
  btns.forEach((b) => { b.disabled = true; });
  try { await dapi(path, { method: 'POST', body }); }
  catch (e) { toast(e.message, 4000); }
  finally {
    busy = false;
    btns.forEach((b, i) => { b.disabled = prev[i]; });
    await load().catch(() => {});
  }
}
// tell the server which patient we think is inside, so a stale screen can't finish the wrong one
const servingId = () => { const t = data && viewDate === config.today && data.tokens.find((x) => x.status === 'serving'); return t ? t.id : 0; };
$('#nextBtn').addEventListener('click', () => act('/next', { expect: servingId() }));
$('#doneBtn').addEventListener('click', () => act('/done', { expect: servingId() }));
$('#skipBtn').addEventListener('click', () => act('/skip', { expect: servingId() }));
// ---------- pause (emergency / important work / running late / break) ----------
const pauseSel = { note: 'Emergency patient', minutes: 15 };
function pickChoice(wrap, btn) { $$('button', wrap).forEach((b) => b.classList.toggle('sel', b === btn)); }
function pausePreview() {
  const w = data ? data.tokens.filter((t) => t.status === 'waiting').length : 0;
  $('#pausePreview').innerHTML = `${icon('clock')}<div><b>${w} waiting patient${w === 1 ? '' : 's'} will be updated</b><p>${pauseSel.minutes ? `Everyone's visiting time moves about ${pauseSel.minutes} min later. Patients whose time moves by ${me.delay_notify_min || 10}+ min get a new-time alert.` : 'Visiting times keep shifting until you resume. Patients get a new-time alert as the delay grows.'}</p></div>`;
}
$('#pauseBtn').addEventListener('click', () => {
  if (me.status === 'paused') return act('/status', { status: 'available' });
  $('#pauseNote').value = ''; pausePreview(); $('#pauseDlg').showModal();
});
$('#pauseReasons').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; pickChoice($('#pauseReasons'), b); pauseSel.note = b.dataset.v; $('#pauseNote').value = ''; });
$('#pauseMins').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; pickChoice($('#pauseMins'), b); pauseSel.minutes = Number(b.dataset.v); pausePreview(); });
$('#pauseGo').addEventListener('click', async () => {
  const note = $('#pauseNote').value.trim() || pauseSel.note;
  $('#pauseDlg').close();
  await act('/status', { status: 'paused', note, minutes: pauseSel.minutes || null });
  toast('Queue paused – patients are getting their new time');
});
document.addEventListener('click', (e) => {
  if (e.target.closest('#resumeBtn')) act('/status', { status: 'available' }).then(() => toast('Resumed – visiting times recalculated'));
  const ex = e.target.closest('[data-extend]'); if (ex) act('/pause/extend', { minutes: Number(ex.dataset.extend) });
  if (e.target.closest('#undoLeave')) act('/leave', { on: false }).then(() => toast('Back on duty – bookings open'));
});

// ---------- leave for today ----------
$('#leaveBtn').addEventListener('click', () => {
  if (me.on_leave) return act('/leave', { on: false }).then(() => toast('Back on duty – bookings open'));
  const w = data && viewDate === config.today ? data.tokens.filter((t) => t.status === 'waiting').length : 0;
  $('#leaveInfo').innerHTML = `Bookings for today will close.${w ? ` <b>${w} patient${w === 1 ? '' : 's'} already booked</b> will be cancelled and informed that you are on leave.` : ''} Tomorrow you are back on duty automatically.`;
  $('#leaveNote').value = ''; $('#leaveDlg').showModal();
});
$('#leaveGo').addEventListener('click', async () => {
  $('#leaveDlg').close();
  try { const r = await dapi('/leave', { method: 'POST', body: { on: true, note: $('#leaveNote').value.trim() } }); toast(`Leave marked${r.cancelled ? ` – ${r.cancelled} patients informed` : ''}`); load(); } catch (e) { toast(e.message); }
});
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea, select') || e.metaKey || e.ctrlKey) return;
  if ((e.key === 'n' || e.key === 'N') && !$('#nextBtn').disabled) $('#nextBtn').click();
});

$('#subTabs').addEventListener('click', (e) => { const b = e.target.closest('.tab'); if (b) setView(b.dataset.v); });
$('#searchBtn').addEventListener('click', () => { const i = $('#searchInput'); i.classList.toggle('hidden'); if (!i.classList.contains('hidden')) i.focus(); else { i.value = ''; search = ''; renderPanel(); } });
$('#searchInput').addEventListener('input', (e) => { search = e.target.value.trim(); if (['stats', 'settings'].includes(view)) setView('all'); else renderPanel(); });

// menus (profile, bell, more, row menus)
function closeMenus(except) { $$('.menu').forEach((m) => { if (m !== except) m.classList.add('hidden'); }); }
function toggleMenu(m) { const open = m.classList.contains('hidden'); closeMenus(m); m.classList.toggle('hidden', !open); }
$('#profileBtn').addEventListener('click', (e) => { if (!e.target.closest('.menu')) toggleMenu($('#profileMenu')); });
$('#bellBtn').addEventListener('click', () => { toggleMenu($('#bellMenu')); $('#bellDot').classList.add('hidden'); store.set('seenNotif', lastNotifAt); });
$('#moreBtn').addEventListener('click', () => toggleMenu($('#moreMenu')));
document.addEventListener('click', (e) => {
  const rm = e.target.closest('[data-rowmenu]');
  if (rm) { toggleMenu(rm.nextElementSibling); return; }
  if (!e.target.closest('.menu, #profileBtn, #bellBtn, #moreBtn')) closeMenus();
});
$('#moreMenu').addEventListener('click', (e) => {
  const b = e.target.closest('[data-more]'); if (!b) return; closeMenus();
  if (b.dataset.more === 'walkin') openWalkin();
});

document.addEventListener('click', async (e) => {
  const c = e.target.closest('[data-cancel]'); const r = e.target.closest('[data-recall]'); const h = e.target.closest('[data-hist]');
  const ar = e.target.closest('[data-arrived]');
  if (ar) { closeMenus(); act(`/arrived/${ar.dataset.arrived}`, { on: ar.dataset.on === '1' }); }
  if (c) { closeMenus(); if (confirm('Cancel this token?')) act(`/cancel/${c.dataset.cancel}`); }
  if (r) { closeMenus(); act(`/recall/${r.dataset.recall}`); }
  if (h) {
    e.preventDefault(); closeMenus();
    const rows = await dapi(`/history?phone=${encodeURIComponent(h.dataset.hist)}`);
    $('#histBody').innerHTML = `<h2>Visit history</h2><p class="muted small" style="margin-top:-4px">${esc(h.dataset.hist)}</p>${rows.length ? `<table><thead><tr><th>Date</th><th>#</th><th>Reason</th><th>Notes</th></tr></thead><tbody>${rows.map((x) => `<tr><td>${esc(x.date)}</td><td>${x.number}</td><td>${esc(x.reason)}</td><td>${esc(x.notes)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No visits.</p>'}`;
    $('#histDlg').showModal();
  }
});

document.addEventListener('focusout', async (e) => {
  if (e.target.id !== 'noteBox') return;
  try { await dapi(`/note/${e.target.dataset.id}`, { method: 'POST', body: { notes: e.target.value } }); } catch (err) { toast(err.message); }
});

function openWalkin() { $('#walkinForm').reset(); $('#wErr').textContent = ''; $('#walkinDlg').showModal(); }
$('#walkinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const t = await dapi('/walkin', { method: 'POST', body: { name: $('#wName').value, phone: $('#wPhone').value, age: $('#wAge').value, reason: $('#wReason').value } });
    $('#walkinDlg').close(); toast(`Walk-in token #${t.number} added`); load();
  } catch (err) { $('#wErr').textContent = err.message; }
});

// ---------- alerts sent (bell) ----------
let lastNotifAt = '';
async function loadNotifs() {
  try {
    const rows = await dapi('/notifications');
    lastNotifAt = rows[0]?.created_at || '';
    $('#bellDot').classList.toggle('hidden', !lastNotifAt || lastNotifAt === store.get('seenNotif', ''));
    $('#notifList').innerHTML = rows.length ? rows.map((n) => `<div><b>#${n.number} ${esc(n.patient_name)}</b> · <span class="muted">${esc({ your_turn: 'Your turn', turn_soon: 'Turn soon', time_changed: 'New time', leave: 'Leave', late_moved: 'Moved back (late)', missed: 'Missed', leave_now: 'Leave home', enroute_hold: 'On the way – place held' }[n.type] || n.type)} via ${esc(n.channel)}${n.ok ? '' : ' (failed)'} · ${esc(n.created_at.slice(11, 16))}</span><br>${esc(n.message)}</div>`).join('') : '<div class="muted">No alerts sent yet.</div>';
  } catch { /* ignore */ }
}

// ---------- AI ----------
chatWidget({
  msgsEl: $('#chatMsgs'), formEl: $('#chatForm'), inputEl: $('#chatInput'), chipsEl: $('#aiChips'),
  greeting: 'Hello Doctor! I can help you with queue summary, patient history, walk-ins, stats, or call next.',
  send: async (messages) => {
    const r = await dapi('/assistant', { method: 'POST', body: { messages } });
    if ((r.actions || []).some((a) => a.type === 'refresh')) load();
    return r;
  },
});

init().catch((e) => toast(e.message));
watchDayChange(() => config.today);
