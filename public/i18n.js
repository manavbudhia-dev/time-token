// Patient app text in plain English and Hindi. Short sentences, no technical words.
const STRINGS = {
  en: {
    langBtn: 'हिंदी',
    bookTitle: "Book today's visit", pickTime: 'Pick a time', name: 'Patient name', mobile: 'Mobile number',
    howFar: 'How long to reach the clinic?', reasonOpt: 'Reason (optional)', bookNow: 'Book',
    bookFor: 'Book for', change: 'Change', bookSlot: (t) => `Book ${t}`, left: (n) => `${n} left`, full: 'Full',
    yourTime: 'Your time', before: (n) => (n === 0 ? 'You are next' : n === 1 ? '1 person before you' : `${n} people before you`),
    token: (n) => `Token ${n}`,
    sYourTurn: "It's your turn! Please go in.",
    sHere: "You're at the clinic. We'll call you soon.",
    sComeNow: 'Please come to the clinic now.',
    sRelax: "Relax at home. We'll message you when to leave.",
    sReachBy: (t) => `Please reach by ${t}`,
    sLeaveBy: (t) => `Leave home around ${t}. We'll remind you.`,
    sMissed: 'You missed your turn. Please tell the reception.',
    sLeaveDay: 'The doctor is not available today. Please book again tomorrow.',
    sCancelled: 'This visit was cancelled.',
    sDone: 'Visit complete. Get well soon!',
    imHere: "✓ I'm at the clinic", checkedIn: "✓ You're checked in",
    setupTitle: 'Get a message when it is time', setupText: "We'll tell you when to leave, and check you in when you reach.", setupBtn: 'Turn on',
    setupIos: 'On iPhone: tap Share, then "Add to Home Screen", and open the app from there.',
    bring: 'What to bring', cancel: 'Cancel visit', cancelQ: 'Cancel this visit?', another: 'Book for someone else',
    now: (n, d) => `Now: Token ${n} · ${d}`, nowNone: (d) => `${d} · no one inside yet`,
    closedLeave: 'The doctor is not available today. Please try tomorrow.', closedOver: "Today's bookings are closed. Please try tomorrow morning.",
    closedFull: 'All times are full today. Please try tomorrow, or visit the reception.', closedDay: 'The clinic is closed today.',
    booked: (n) => `Booked! Token ${n}`, checkedToast: "✓ You're checked in", cancelledToast: 'Visit cancelled',
    help: 'Help', notDoctor: 'This assistant helps with bookings only – not medical advice. Emergency? Call 112.',
    otherPhone: 'Booked from another phone?', find: 'Find my visit', tokenNo: 'Token number',
    helpQ: ['When is my turn?', 'Cancel my visit', 'Clinic timings'],
    greet: 'Hello! Ask me about your visit time, booking or clinic timings.',
    min: (m) => `${m} min`, minPlus: '60+ min', moreTimes: 'More times',
  },
  hi: {
    langBtn: 'English',
    bookTitle: 'आज का समय बुक करें', pickTime: 'समय चुनें', name: 'मरीज़ का नाम', mobile: 'मोबाइल नंबर',
    howFar: 'क्लिनिक पहुँचने में कितना समय लगता है?', reasonOpt: 'वजह (ज़रूरी नहीं)', bookNow: 'बुक करें',
    bookFor: 'किसके लिए', change: 'बदलें', bookSlot: (t) => `${t} बुक करें`, left: (n) => `${n} बाकी`, full: 'भरा हुआ',
    yourTime: 'आपका समय', before: (n) => (n === 0 ? 'अगला नंबर आपका है' : `आपसे पहले ${n} लोग`),
    token: (n) => `टोकन ${n}`,
    sYourTurn: 'आपकी बारी है! अंदर जाइए।',
    sHere: 'आप क्लिनिक में हैं। जल्दी बुलाएँगे।',
    sComeNow: 'कृपया अभी क्लिनिक आ जाइए।',
    sRelax: 'घर पर आराम करें। निकलने का समय होने पर हम मैसेज करेंगे।',
    sReachBy: (t) => `${t} तक पहुँच जाइए`,
    sLeaveBy: (t) => `लगभग ${t} बजे घर से निकलें। हम याद दिलाएँगे।`,
    sMissed: 'आपकी बारी निकल गई। रिसेप्शन पर बताइए।',
    sLeaveDay: 'डॉक्टर आज उपलब्ध नहीं हैं। कृपया कल फिर बुक करें।',
    sCancelled: 'यह विज़िट रद्द हो गई है।',
    sDone: 'विज़िट पूरी हुई। जल्दी ठीक हो जाइए!',
    imHere: '✓ मैं क्लिनिक पहुँच गया', checkedIn: '✓ आप पहुँच गए हैं',
    setupTitle: 'समय होने पर मैसेज पाएँ', setupText: 'हम बताएँगे कब निकलना है, और पहुँचते ही हाज़िरी लगा देंगे।', setupBtn: 'चालू करें',
    setupIos: 'iPhone पर: Share दबाएँ, फिर "Add to Home Screen", और वहीं से ऐप खोलें।',
    bring: 'साथ क्या लाएँ', cancel: 'विज़िट रद्द करें', cancelQ: 'यह विज़िट रद्द करें?', another: 'किसी और के लिए बुक करें',
    now: (n, d) => `अभी: टोकन ${n} · ${d}`, nowNone: (d) => `${d} · अभी कोई अंदर नहीं`,
    closedLeave: 'डॉक्टर आज उपलब्ध नहीं हैं। कृपया कल कोशिश करें।', closedOver: 'आज की बुकिंग बंद हो गई है। कल सुबह कोशिश करें।',
    closedFull: 'आज सब समय भर गए हैं। कल कोशिश करें या रिसेप्शन पर आएँ।', closedDay: 'क्लिनिक आज बंद है।',
    booked: (n) => `बुक हो गया! टोकन ${n}`, checkedToast: '✓ हाज़िरी लग गई', cancelledToast: 'विज़िट रद्द हो गई',
    help: 'मदद', notDoctor: 'यह सहायक सिर्फ़ बुकिंग में मदद करता है – डॉक्टरी सलाह नहीं। इमरजेंसी? 112 पर कॉल करें।',
    otherPhone: 'दूसरे फ़ोन से बुक किया था?', find: 'मेरी विज़िट ढूँढें', tokenNo: 'टोकन नंबर',
    helpQ: ['मेरी बारी कब आएगी?', 'मेरी विज़िट रद्द करें', 'क्लिनिक का समय'],
    greet: 'नमस्ते! अपनी विज़िट का समय, बुकिंग या क्लिनिक का समय पूछिए।',
    min: (m) => `${m} मिनट`, minPlus: '60+ मिनट', moreTimes: 'और समय',
  },
};

let LANG = (() => { const s = store.get('lang', null); if (s) return s; return /^hi/i.test(navigator.language || '') ? 'hi' : 'en'; })();
const t = (key, ...args) => { const v = (STRINGS[LANG] && STRINGS[LANG][key]) ?? STRINGS.en[key]; return typeof v === 'function' ? v(...args) : v; };
function applyStaticText() {
  document.documentElement.lang = LANG;
  $$('[data-t]').forEach((el) => { el.textContent = t(el.dataset.t); });
  $$('[data-ph]').forEach((el) => { el.placeholder = t(el.dataset.ph); });
  const lb = $('#langBtn'); if (lb) lb.textContent = t('langBtn');
}
