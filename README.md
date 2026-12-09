# Clinic Token System

A live token system for doctors and patients. Patients book a token, see which number is being served right now, and get their approximate time. The app alerts them before their turn, leaving a buffer so they can reach the clinic. Doctors run the queue from a web dashboard, and both sides have an AI assistant.

## Design: simple for every age group

The smart parts (delays, pauses, exit-synced timing, auto check-in, grace moves) run underneath. People only see what to do next.

**Patient app:** one screen, no tabs.
- **Booking:** pick a time from big buttons (next 4 shown, "More times" for the rest) and tap **Book**. A returning patient is remembered on the phone, so the next booking is a **single tap** ("Book for Manav · Book 10 – 11 AM"). "Book for someone else" adds a family member.
- **Visit card:** one large time, **one plain sentence** (e.g. "Relax at home. We'll message you when to leave." / "Please come to the clinic now." / "It's your turn!") and **one big button**, "I'm at the clinic". Internal states like doctor paused, holds or auto check-in are never shown; the time and sentence simply update.
- **One-tap setup:** a single "Turn on" switches on both reminders and auto check-in. It is asked once and never nags.
- **English / हिंदी** toggle. Large text (17px+), tap targets of 48–76px, high contrast. Help is a "?" button (assistant + find a booking from another phone).

**Reception dashboard:**
- One huge **"Next patient · #13 Ramesh"** button that names who comes next. Next to it: **Not here**, **Doctor busy** and **Walk-in**. Rarely used actions sit behind ⋮.
- One summary line instead of tiles: "4 waiting · 12 seen · On time · last patient ~1:20 PM".
- A plain list: token, name, a status chip (✓ Here / On the way / Not here yet / Missed turn), the time, and one obvious action per row ("Mark here", "Call back").
- **Doctor busy** has 3 reasons and 4 durations, all big buttons.
- Sidebar has only Today, Reports and Settings (also in the profile menu on phones). The AI assistant is in ⋮ → Ask AI.
- Keyboard / clicker: **N**, **→** or **PageDown** = Next patient. A USB foot pedal or presenter clicker works out of the box.

**Usage metrics (Reports → "How patients use the app"):** anonymous daily counters with no IP and no patient data. They show the share of booking screens that end in a booking, bookings done with one tap, patients who turn on alerts, and automatic check-ins, so you can see where people struggle.

## Features

The core idea is **visiting time, not token number**. Every patient sees the time they should come, and that time is recalculated live whenever the doctor is late, handles an emergency, steps away for important work, or the queue moves faster or slower than planned.

**Patient app** (`/`, installable as a PWA)
- **Same-day booking only.** Booking opens daily for today. The patient picks the doctor and a time slot (default 30 min, grouped Morning / Afternoon / Evening, with tokens left shown). Slots that are already over, or full, can't be picked. If the doctor is on leave, the clinic is closed or today's OPD is over, booking is blocked with a clear message.
- **My visit:** the big number on screen is the visiting time. A pill shows "On time", "20 min late (was 10:15)" or "10 min early". Below it: patients ahead, token number, wait time and "leave so you reach by" (ETA minus buffer). All of it updates live.
- **When the doctor is paused** (emergency, important work, running late, break), the patient sees why and when the doctor is expected back. The visiting time already includes that delay.
- **Alerts** (in-app and Web Push): *new visiting time* (when the time moves later or earlier by N+ minutes, default 10), *turn coming soon*, *your turn*, and *doctor on leave today*.
- **Live tab and AI assistant** (Hindi, Hinglish or English): what's running now, "mera time kya hai", booking today's slot.

**Doctor dashboard** (`/doctor.html`)
- **On duty / On leave toggle** in the top bar. Leave closes today's bookings, cancels today's waiting tokens and informs those patients. The next day the doctor is back on duty automatically.
- **Pause dialog:** reason (Emergency patient / Important work / Running late / Short break / custom) and expected time away (5–60 min or "not sure"). All waiting patients get their new time. While paused, a banner shows the time left, a **+10 min** button and **Resume**. Resuming recalculates everyone's time again, so patients hear when the doctor is back early.
- **Schedule pill:** "20 min behind", "On time" or "5 min ahead".
- **Queue controls:** Call Next (`N`), Done, Skip, Recall, Walk-in, notes, history, 14-day stats, settings (slot length, minutes per patient, buffer, new-time alert threshold and more).
- **AI assistant** can also pause the queue with a reason and duration.

**Smart call order + late grace window**
- Patients **check in** when they reach: the "I've reached" button in the app, scanning the reception QR (dashboard ⋮ → *Print check-in QR*), replying **5** on WhatsApp, or staff tapping *Mark arrived*. Walk-ins are checked in automatically.
- **Call Next** calls the first patient in queue order **who has checked in**. Absent patients ahead of them are moved back by *N* places (default 2) and get a message with their new time. After *M* moves (default 2) they are marked skipped, and the doctor can still Recall them. If nobody uses check-in, plain token order is used.
- **Skip** on a patient who was called but isn't there applies the same grace move instead of dropping them.
- Settings: Smart call order on/off, "move back by", "max moves before skip".

**Leave-home time**
- At booking (app, or WhatsApp) the patient says how long it takes to reach the clinic. The card shows **"Leave home by 7:34 AM"** (visiting time − travel − buffer) and updates live. A **"leave home now"** alert goes out at that moment. If the doctor gets delayed, the alert is re-armed for the new time.

**Clinic type** (Dashboard → Settings, per doctor): General Physician, Dentist, Eye Specialist, Skin, Child, ENT, Gynaecologist or Physiotherapist. Each type sets:
- the visit reasons patients tap at booking (app and WhatsApp), for example Toothache / Cleaning / RCT sitting for a dentist;
- the **"Before you come"** message shown at booking, on the patient's card and in the WhatsApp confirmation. For an eye clinic: "dilation drops may be used, don't drive, bring someone". The doctor can write their own message instead;
- recommended timings (minutes per patient, slot length, buffer), applied when the type is changed if the doctor agrees.
Presets are in `src/specialties.js`. To add a new type, add an entry there.

**Leave home at the right time (synced with real patient exits)**

The "leave home now" alert is not based on the clock alone, so a doctor who comes back early and then gets busy again doesn't leave patients waiting at the clinic:
- It is **held while the doctor is paused**, and after a resume it is **held until the queue really moves**: one patient called or finished, or 10 quiet minutes (`STABLE_AFTER_RESUME_MIN`).
- It only goes out when **few enough patients are ahead**: the patients ahead must fit in the patient's travel time plus buffer, measured in this doctor's real average consultation. Their exits are what bring the patient's turn.
- It adds a small **learned allowance** for this doctor's usual interruptions. Every pause is recorded in `doctor_pauses`; for example, if 8 % of OPD time is usually lost to interruptions, a patient 40 min away gets about 3 extra minutes.
- **Earlier** visiting times are only announced once the queue is moving again, which prevents "come now" followed by "wait again".
- **Patients already on the way are protected.** If the doctor gets busy again, they get "aapki jagah safe hai, aaraam se aayein", never a second "leave now". If they're called before they could arrive, they are moved back without losing a grace chance.

**Auto check-in by location (geofence)**
- Doctor → Settings → *Clinic location*: press "Use this device's location" inside the clinic and set the radius (default 150 m).
- The patient taps "Auto check-in when I reach" once. Whenever the app is open (or opened from any of our notifications) within the radius, they are checked in automatically. Their position is compared with the clinic on the server and never stored.
- Limitation: web apps can only read location while the app is on screen, so check-in happens when the patient opens the app or taps a notification. Fully automatic background geofencing needs a native Android/iOS app.

**Live lock-screen card**
- Patients with alerts turned on get one notification per visit that silently updates (visiting time, patients ahead, when to leave or "on the way", doctor paused). It has an **"I've reached"** button that checks in straight from the lock screen, where the phone supports notification buttons. The card closes with "your turn" or "visit complete".
- The card starts 2 hours before the visit and updates at most every 2 minutes, or sooner near the turn. Important alerts (leave now, your turn, new time) still arrive as separate notifications with high delivery priority.
- On iPhone, alerts work only after the app is added to the Home Screen (iOS 16.4+). A phone that is switched off gets nothing; WhatsApp alerts cover that once connected.

**TV display** (`/display.html?doctor=1`).

## How the visiting time is calculated

- **Average consultation time** is learned from real visits (call → done, last 14 days, outliers removed, blended with the default until there are 5 samples).
- **Visiting time** for each waiting patient: the queue starts from the latest of now, OPD start, the doctor's expected return (when paused), or when the current patient should finish. Then each patient ahead adds one average consultation. Nobody gets a time earlier than their booked slot, and the break is skipped. The whole list is recalculated after every action and every minute. So if the doctor simply hasn't arrived, times slide forward on their own.
- **New-time alert:** the system remembers the last time it told each patient. When the new time differs by the threshold or more (later or earlier), it sends the new time and how early to leave.
- **Slots:** each slot holds (slot length ÷ default minutes per patient) tokens and owns a fixed block of token numbers, so numbers follow time order. Walk-ins join the current slot.

## Run locally

```bash
# Node 22.5+ (uses built-in node:sqlite – no native build)
npm install
cp .env.example .env      # edit CLINIC_NAME, PINs, AI key
npm start
```
- Patient app: http://localhost:3000
- Doctor: http://localhost:3000/doctor.html. On first run Dr. Sharma is created with PIN `1234`; **change the PIN in Settings**.
- TV: http://localhost:3000/display.html?doctor=1

Add more doctors:
```bash
npm run add-doctor -- "Dr. Mehta" "Pediatrician" 4321
```

## Deploy (e.g. Oracle VM next to n8n)

```bash
docker build -t clinic-token .
docker run -d --name clinic-token -p 3000:3000 -v clinic-data:/app/data --env-file .env --restart unless-stopped clinic-token
```
Put it behind your reverse proxy (Caddy/Nginx) on HTTPS. **Web Push and service workers only work on HTTPS** (or localhost). The reverse proxy must pass WebSocket upgrades for `/socket.io/`.

## AI assistant

Set `AI_BASE_URL`, `AI_API_KEY` and `AI_MODEL` to any OpenAI-compatible Chat Completions API that supports tool calling (OpenAI, Gemini's OpenAI endpoint, Groq, OpenRouter, Ollama). Without a key, a basic keyword bot answers status, timing and summary questions.

Safety: the patient bot is told not to diagnose or prescribe, and to send emergencies to 112 or the nearest hospital.

## WhatsApp booking & alerts (n8n)

Two importable n8n workflows are in `n8n/`.

**1. Booking bot** – `n8n/1-whatsapp-booking-bot.json`
`WhatsApp Trigger → HTTP Request (POST /api/integrations/whatsapp) → If reply → WhatsApp Send`
- In `.env` set `INTEGRATION_KEY=<long random secret>` and `PUBLIC_URL=https://token.zealcoder.in`, then restart.
- In n8n: import the file, pick your WhatsApp credentials on the trigger and send nodes, paste your **Phone number ID** in *Send reply*, and paste the key into the `x-api-key` header of *Clinic bot*. Then activate.
- Patients message your WhatsApp number. The menu is: **1** book today's slot (doctor → slot → name → travel minutes), **2** my visiting time, **3** what's running now, **4** cancel, **5** check-in, **0** menu. Free-text questions go to the AI assistant if `AI_API_KEY` is set. Each reply includes a live link that opens the app with their token.
- The endpoint also accepts a simple body `{ "phone": "9198…", "text": "1", "name": "Ravi" }`, so you can use it from any other tool.

**2. Patient alerts** – `n8n/2-whatsapp-patient-alerts.json`
`Webhook (POST /webhook/clinic-alerts) → If phone → WhatsApp Send {{$json.body.whatsappText}}`
- Set `NOTIFY_WEBHOOK_URL=https://<your-n8n>/webhook/clinic-alerts` in `.env`. Every alert (new visiting time, leave home now, turn soon, your turn, moved back, missed, doctor on leave) is POSTed with `to` (91XXXXXXXXXX) and a ready `whatsappText`.

**WhatsApp's 24-hour rule:** free-form messages can only be sent within 24 hours of the patient's last message to you. Patients who booked on WhatsApp the same day are inside that window. To alert app-only patients on WhatsApp, create an approved *utility template* and switch the send node to template mode. Meta's pricing for these messages changes over time, so check their current rates.

The node settings in these JSON files were written by hand and have not been imported into a live n8n instance yet. If a node shows a warning after import, re-select the credentials and fields, and keep the same expressions.

## WhatsApp / Telegram (other providers)

Set `NOTIFY_WEBHOOK_URL` to an n8n webhook. Every alert is POSTed as:
```json
{ "type": "turn_soon", "tokenId": 12, "number": 12, "doctor": "Dr. Sharma",
  "title": "...", "body": "...", "eta": "2026-12-04T12:40:00.000Z", "waitMin": 14,
  "phone": "9876543210", "patientName": "Sita Devi", "date": "2026-12-04" }
```
In n8n, send it to the WhatsApp Cloud API or a Telegram node. No code change is needed. All alerts are also logged in the `notifications` table.

## API (short)

| Public | |
|---|---|
| `GET /api/doctors`, `GET /api/doctors/:id/state`, `GET /api/doctors/:id/days` | list doctors, live state, bookable days |
| `POST /api/book` `{doctorId,date,name,phone,age,reason}` | returns the token plus `accessKey` |
| `GET /api/tokens/:id?key=` · `POST /api/tokens/:id/cancel` · `POST /api/tokens/:id/push` | token view / cancel / save push subscription |
| `POST /api/find-token` `{phone,number,date}` · `POST /api/assistant` | recover a booking · patient AI |

| Doctor (`Authorization: Bearer <session>` from `POST /api/doctor/login`) | |
|---|---|
| `GET /queue?date=` · `POST /next` · `/done` · `/skip` · `/recall/:id` · `/cancel/:id` · `/walkin` · `/status` · `/note/:id` | queue control |
| `PUT /settings` · `GET /stats?days=` · `GET /history?phone=` · `POST /assistant` | settings, analytics, AI |

Socket.io events: emit `watch_doctor` (id) → receive `state`; emit `watch_token` ({id,key}) → receive `token` and `alert`.

## Project layout
```
src/server.js     Express + Socket.io, routes, auth, minute ticker
src/queue.js      booking, token flow, avg time, ETA, stats
src/notifier.js   alerts: in-app, web push, webhook
src/ai.js         patient + doctor assistants (tool calling)
src/db.js         SQLite schema
public/           patient app, doctor dashboard, TV display, service worker
```

## Security & safety

**Access**
- Doctor PINs are stored hashed (scrypt with a salt). Older plaintext PINs are hashed automatically on start.
- PINs must be 6–8 digits; common ones (123456, 111111…) are refused. The seed / weak PINs must be changed at first login, and the dashboard is blocked until then.
- Changing a PIN logs out every other device.
- 5 wrong PINs lock that doctor's login for 15 min, on top of the per-IP rate limit.
- Admin endpoint needs an `ADMIN_PIN` of 8+ characters. The WhatsApp endpoint needs an `INTEGRATION_KEY` of 24+ characters. Both use constant-time comparison.

**Web**
- Strict Content-Security-Policy (no inline scripts), plus `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: no-referrer` (live links carry a token key). API answers are not cached, and HSTS is sent on HTTPS.
- Rate limits use the real client IP behind nginx/Caddy/Docker (`TRUST_PROXY`).
- Booking caps: 10 per minute and 40 per day per network, and at most `MAX_TOKENS_PER_PHONE` active tokens per phone per day.
- Input limits: name 60, reason 120, notes 2000 characters, age 0–120. Control characters and `<>` are stripped from names.

**Patient privacy**
- Patients only see their own token (secret key per token). Live screens show no names.
- **Data retention:** patient name, phone, reason and notes are removed after `RETENTION_DAYS` (default 180); stats stay. Push subscriptions, WhatsApp sessions, old alerts and audit entries are cleaned up automatically.
- **Audit log** (`audit_log` table): every login, failed login and dashboard change, with time and IP. PINs and note text are not stored.

**Patient safety (AI and WhatsApp)**
- Messages that look like an emergency (chest pain, breathing trouble, unconsciousness, heavy bleeding, stroke, seizure, poisoning…) get a fixed reply to call **112** or go to emergency. They never reach the AI and are never offered a token.
- Self-harm messages get **Tele-MANAS 14416** (free, 24x7) and 112.
- The AI is told it is not a doctor: no diagnosis, medicines, doses or home remedies; clinic topics only; never reveals other patients' details; ignores attempts to override its rules. Replies are length-limited and time out after 30 seconds.
- The patient assistant shows a "not medical advice – emergency? call 112" note.
- Alert storms are capped at `MAX_ALERTS_PER_TOKEN` per day ("your turn" and "doctor on leave" always go out).

**Server**
- The Docker image runs as an unprivileged user with a read-only filesystem, no Linux capabilities, `no-new-privileges`, memory and process limits, and a health check. Only the `data/` folder is writable.

**Not covered here (do these yourself)**
- Back up `data/` daily, ideally encrypted, kept off the server.
- Keep the VM patched and SSH key-only.
- Get the clinic's consent text and privacy policy right under India's DPDP Act.
- An OTP check on phone numbers is still a good next step once WhatsApp or SMS is connected.

## Not included yet / ideas
- Multi-clinic (SaaS) tenancy and a separate receptionist login (right now doctors share the dashboard login).
- OTP check of the phone number at booking. Add it when WhatsApp or SMS is connected.
- Payments for paid consultations or advance booking.
