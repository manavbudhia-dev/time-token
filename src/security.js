// Security & safety helpers: PIN hashing, login lockout, HTTP security headers, audit log, emergency detection.
const crypto = require('crypto');
const { db } = require('./db');

// ---------- PIN hashing (scrypt, per-PIN salt) ----------
const isHashed = (v) => typeof v === 'string' && v.startsWith('scrypt$');
function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPin(pin, stored) {
  if (!stored) return false;
  if (!isHashed(stored)) { // legacy plaintext (migrated at startup, kept for safety)
    const a = Buffer.from(String(pin)); const b = Buffer.from(String(stored));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  const [, salt, hash] = stored.split('$');
  const got = crypto.scryptSync(String(pin), salt, 32);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

const WEAK_PINS = new Set(['0000', '1111', '1234', '4321', '1212', '2222', '9999', '000000', '111111', '123456', '654321', '123123', '112233', '121212', '999999', '12345678', '00000000']);
function pinProblem(pin) {
  const p = String(pin || '');
  if (!/^\d{4,8}$/.test(p)) return 'PIN must be 4 to 8 digits';
  if (p.length < 6) return 'Use at least 6 digits for the PIN';
  if (WEAK_PINS.has(p) || /^(\d)\1+$/.test(p)) return 'This PIN is too easy to guess. Choose another one.';
  return null;
}

// Hash any plaintext PINs left from older versions; force a change if the old PIN was weak.
function migratePins() {
  for (const d of db.prepare('SELECT id, pin FROM doctors').all()) {
    if (isHashed(d.pin)) continue;
    const weak = Boolean(pinProblem(d.pin));
    db.prepare('UPDATE doctors SET pin=?, must_change_pin=? WHERE id=?').run(hashPin(d.pin), weak ? 1 : 0, d.id);
  }
}

// ---------- login lockout (per doctor, on top of the per-IP rate limit) ----------
const fails = new Map(); // doctorId -> { count, until }
const MAX_FAILS = 5; const LOCK_MS = 15 * 60_000;
function lockedFor(doctorId) {
  const f = fails.get(doctorId);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0;
}
function loginFailed(doctorId) {
  const f = fails.get(doctorId) || { count: 0, until: 0 };
  f.count += 1;
  if (f.count >= MAX_FAILS) { f.until = Date.now() + LOCK_MS; f.count = 0; }
  fails.set(doctorId, f);
}
const loginOk = (doctorId) => fails.delete(doctorId);

// ---------- HTTP security headers ----------
function headers(req, res, next) {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",                                   // no inline scripts / handlers
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');         // live links carry a token key in the URL
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self), payment=()');   // location only for our own pages (auto check-in)
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');   // patient data never cached
  next();
}

// ---------- audit log (who did what, from where) ----------
function audit(req, action, detail = {}) {
  try {
    db.prepare('INSERT INTO audit_log(doctor_id, action, token_id, detail, ip) VALUES(?,?,?,?,?)')
      .run(req.doctorId || detail.doctorId || null, action, detail.tokenId || null, JSON.stringify(detail).slice(0, 500), req.ip || '');
  } catch (e) { console.error('audit', e.message); }
}

// ---------- emergency / crisis detection (runs before any AI) ----------
// The assistant is a front-desk helper, not a doctor. Messages that look like a medical emergency or a
// mental-health crisis get an immediate fixed answer pointing to real help, in Hinglish + English.
const EMERGENCY = [
  /chest pain|seene (me|mein) dard|chhati (me|mein) dard|heart attack|dil ka daura/i,
  /(can'?t|cannot|not able to) breathe|saans (nahi|nhi|na) (aa|le)|saans lene (me|mein) (dikkat|taklif)|breathless/i,
  /unconscious|behosh|fainted|not responding|hosh (nahi|nhi)/i,
  /heavy bleeding|bahut (khoon|blood)|bleeding (a lot|heavily|won'?t stop)|khoon (ruk nahi|band nahi)/i,
  /stroke|face drooping|lakwa|paralys/i,
  /seizure|fits? (aa|pad)|mirgi|convulsion/i,
  /poison|zeher|overdose|swallowed (pills|tablets)/i,
  /accident|severe burn|jal gaya|snake ?bite|saanp ne kaat/i,
];
const CRISIS = [/suicid|kill myself|end my life|want to die|marna chahta|marna chahti|khudkushi|aatmahatya|self[- ]?harm|khud ko nuksan/i];

function detectEmergency(text) {
  const t = String(text || '');
  if (CRISIS.some((r) => r.test(t))) {
    return 'Aap akele nahi hain. 💙 Kripya abhi Tele-MANAS ko call karein: *14416* ya 1-800-891-4416 (free, 24x7, apni bhasha mein baat kar sakte hain). Turant khatra ho to *112* par call karein ya nazdeeki hospital jaayein. Kisi bharose ke insaan ko abhi apne paas bulaayein.\n\nYou are not alone. Please call Tele-MANAS at 14416 (free, 24x7). If you are in immediate danger, call 112.';
  }
  if (EMERGENCY.some((r) => r.test(t))) {
    return '⚠️ Ye emergency ho sakti hai. Token ka intezaar na karein – turant *112* par call karein ya nazdeeki hospital ke emergency mein jaayein. Clinic mein hain to abhi reception ko batayein.\n\nThis may be an emergency. Do not wait for a token – call 112 or go to the nearest emergency department now.';
  }
  return null;
}

module.exports = { hashPin, verifyPin, pinProblem, migratePins, isHashed, lockedFor, loginFailed, loginOk, headers, audit, detectEmergency };
