// Shared helpers for patient app, dashboard and TV display
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body, auth } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Bearer ${auth}`;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.status = res.status; throw e; }
  return data;
}

const store = {
  get(k, def) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch { return def; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};

function toast(msg, ms = 2600) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t); setTimeout(() => t.remove(), ms);
}

function fmtDate(date) {
  const d = new Date(`${date}T00:00:00`);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((d - today) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
}

function sinceText(sqlTime) {
  if (!sqlTime) return '';
  const m = Math.round((Date.now() - new Date(sqlTime.replace(' ', 'T'))) / 60000);
  return m < 1 ? 'just now' : `${m} min`;
}

function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.35, 0.7].forEach((t) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.25, ctx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.3);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.3);
    });
  } catch { /* audio blocked */ }
}

const statusPill = (doc) => {
  if (doc.on_leave || doc.status === 'off') return `<span class="pill bad"><span class="dot"></span>On leave today${doc.status_note ? ' · ' + esc(doc.status_note) : ''}</span>`;
  if (doc.status === 'paused') return `<span class="pill warn"><span class="dot"></span>Paused${doc.status_note ? ' · ' + esc(doc.status_note) : ''}${doc.pause && doc.pause.untilText ? ' · back ~' + esc(doc.pause.untilText) : ''}</span>`;
  return '<span class="pill ok live"><span class="dot"></span>Available</span>';
};

// Chat widget used by both patient app and doctor dashboard
function chatWidget({ msgsEl, formEl, inputEl, chipsEl, send, greeting }) {
  const history = [];
  const add = (role, content) => {
    const div = document.createElement('div'); div.className = `msg ${role}`; div.textContent = content;
    msgsEl.appendChild(div); msgsEl.scrollTop = msgsEl.scrollHeight; return div;
  };
  if (greeting) add('assistant', greeting);
  async function ask(text) {
    if (!text.trim()) return;
    history.push({ role: 'user', content: text }); add('user', text);
    const thinking = add('assistant', '…');
    try {
      const r = await send(history);
      thinking.textContent = r.reply || '(no reply)';
      history.push({ role: 'assistant', content: r.reply || '' });
      return r;
    } catch (e) { thinking.textContent = `⚠️ ${e.message}`; history.pop(); }
  }
  formEl.addEventListener('submit', (e) => { e.preventDefault(); const v = inputEl.value; inputEl.value = ''; ask(v); });
  if (chipsEl) chipsEl.addEventListener('click', (e) => { const c = e.target.closest('.chip'); if (c) ask(c.dataset.q || c.textContent.trim()); });
  return { ask };
}

// If the page stays open past midnight, the server's "today" changes: reload so the
// queue, buttons and dates switch to the new day.
function watchDayChange(getToday) {
  setInterval(async () => {
    try { const c = await api('/api/config'); if (c.today !== getToday()) location.reload(); } catch { /* offline */ }
  }, 60_000);
}
