// SQLite storage (Node 22+ built-in node:sqlite, no native build needed)
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'clinic.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;   -- scripts (add-doctor) may write while the server runs
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS doctors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  specialty TEXT DEFAULT '',
  pin TEXT NOT NULL,
  start_time TEXT DEFAULT '10:00',
  end_time TEXT DEFAULT '14:00',
  break_start TEXT DEFAULT '',
  break_end TEXT DEFAULT '',
  work_days TEXT DEFAULT 'mon,tue,wed,thu,fri,sat',
  avg_default_min REAL DEFAULT 8,
  buffer_min INTEGER DEFAULT 10,
  alert_ahead INTEGER DEFAULT 2,
  max_tokens INTEGER DEFAULT 0,
  status TEXT DEFAULT 'available',      -- available | paused | off
  status_note TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id INTEGER NOT NULL REFERENCES doctors(id),
  date TEXT NOT NULL,                   -- YYYY-MM-DD (clinic local)
  number INTEGER NOT NULL,
  queue_order REAL NOT NULL,
  patient_name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  age INTEGER,
  reason TEXT DEFAULT '',
  source TEXT DEFAULT 'app',            -- app | walkin | ai
  status TEXT DEFAULT 'waiting',        -- waiting | serving | done | skipped | cancelled
  est_time TEXT,                        -- ETA given at booking
  access_key TEXT NOT NULL,
  notes TEXT DEFAULT '',
  booked_at TEXT DEFAULT (datetime('now','localtime')),
  called_at TEXT,
  done_at TEXT,
  notified_soon INTEGER DEFAULT 0,
  notified_turn INTEGER DEFAULT 0,
  UNIQUE(doctor_id, date, number)
);
CREATE INDEX IF NOT EXISTS idx_tokens_doc_date ON tokens(doctor_id, date);
CREATE INDEX IF NOT EXISTS idx_tokens_phone ON tokens(phone);

CREATE TABLE IF NOT EXISTS push_subs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  sub_json TEXT NOT NULL,
  UNIQUE(token_id, endpoint)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id INTEGER,
  action TEXT NOT NULL,
  token_id INTEGER,
  detail TEXT,
  ip TEXT,
  at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_audit_doc ON audit_log(doctor_id, at);

CREATE TABLE IF NOT EXISTS doctor_pauses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doctor_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  started_at TEXT NOT NULL,      -- ISO
  ended_at TEXT,                 -- ISO, NULL while paused
  note TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pauses_doc ON doctor_pauses(doctor_id, date);

CREATE TABLE IF NOT EXISTS ui_events (
  day TEXT NOT NULL,
  name TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, name)
);

CREATE TABLE IF NOT EXISTS wa_sessions (
  phone TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER,
  type TEXT,
  channel TEXT,
  message TEXT,
  ok INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
`);

// lightweight migrations for databases created by older versions
for (const sql of [
  'ALTER TABLE doctors ADD COLUMN slot_min INTEGER DEFAULT 30',
  'ALTER TABLE tokens ADD COLUMN slot_start TEXT',
  'ALTER TABLE tokens ADD COLUMN notified_eta TEXT',
  'ALTER TABLE doctors ADD COLUMN leave_date TEXT',
  'ALTER TABLE doctors ADD COLUMN pause_until TEXT',
  'ALTER TABLE doctors ADD COLUMN delay_notify_min INTEGER DEFAULT 10',
  'ALTER TABLE doctors ADD COLUMN smart_call INTEGER DEFAULT 1',
  'ALTER TABLE doctors ADD COLUMN grace_shift INTEGER DEFAULT 2',
  'ALTER TABLE doctors ADD COLUMN grace_max INTEGER DEFAULT 2',
  "ALTER TABLE doctors ADD COLUMN clinic_type TEXT DEFAULT 'general'",
  "ALTER TABLE doctors ADD COLUMN visit_instructions TEXT DEFAULT ''",
  'ALTER TABLE doctors ADD COLUMN session_version INTEGER DEFAULT 1',
  'ALTER TABLE doctors ADD COLUMN must_change_pin INTEGER DEFAULT 0',
  'ALTER TABLE doctors ADD COLUMN clinic_lat REAL',
  'ALTER TABLE doctors ADD COLUMN clinic_lng REAL',
  'ALTER TABLE doctors ADD COLUMN geofence_m INTEGER DEFAULT 150',
  'ALTER TABLE tokens ADD COLUMN live_sig TEXT',
  'ALTER TABLE tokens ADD COLUMN live_at INTEGER',
  'ALTER TABLE doctors ADD COLUMN resumed_at TEXT',
  'ALTER TABLE doctors ADD COLUMN last_move_at TEXT',
  'ALTER TABLE tokens ADD COLUMN leave_sent_at INTEGER',
  'ALTER TABLE tokens ADD COLUMN arrived_at TEXT',
  'ALTER TABLE tokens ADD COLUMN bumps INTEGER DEFAULT 0',
  'ALTER TABLE tokens ADD COLUMN travel_min INTEGER',
  'ALTER TABLE tokens ADD COLUMN notified_leave INTEGER DEFAULT 0',
]) { try { db.exec(sql); } catch { /* column already exists */ } }

function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
}

module.exports = { db, getSetting, setSetting };
