// Date/time helpers. All times are clinic-local (TZ env, default Asia/Kolkata).
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function pad(n) { return String(n).padStart(2, '0'); }

function dateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function today() { return dateStr(new Date()); }

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + n);
  return dateStr(d);
}

// "2026-12-04" + "10:30" -> Date (local)
function at(date, hhmm) {
  if (!hhmm) return null;
  return new Date(`${date}T${hhmm}:00`);
}

function dayKey(date) { return DAY_KEYS[new Date(`${date}T00:00:00`).getDay()]; }

// SQLite localtime text "2026-12-04 10:31:05" -> Date
function parseLocal(s) { return s ? new Date(s.replace(' ', 'T')) : null; }

function nowLocalSql() {
  const d = new Date();
  return `${dateStr(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtTime(d) {
  if (!d) return '';
  let h = d.getHours();
  const m = pad(d.getMinutes());
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${h}:${m} ${ap}`;
}

function minutesBetween(a, b) { return (b - a) / 60000; }

module.exports = { today, dateStr, addDays, at, dayKey, parseLocal, nowLocalSql, fmtTime, minutesBetween, pad };
