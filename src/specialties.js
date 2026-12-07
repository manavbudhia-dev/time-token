// Clinic types: each preset gives recommended timings, common visit reasons (quick-pick chips at booking)
// and the "before you come" instructions sent with every booking. Doctors can override the instructions.
const SPECIALTIES = {
  general: {
    label: 'General Physician', emoji: '🩺',
    defaults: { avg_default_min: 8, slot_min: 30, buffer_min: 10 },
    reasons: ['Fever', 'Cough & cold', 'BP / Sugar check', 'Stomach problem', 'Follow-up', 'Show reports'],
    instructions: 'Purani prescription, reports aur chal rahi dawaiyon ki list saath laayein.',
  },
  dental: {
    label: 'Dentist', emoji: '🦷',
    defaults: { avg_default_min: 20, slot_min: 30, buffer_min: 10 },
    reasons: ['Checkup', 'Toothache', 'Cleaning', 'Filling', 'RCT sitting', 'Braces adjustment', 'Extraction', 'Crown / denture fitting'],
    instructions: 'Aane se pehle brush kar lein. Purane dental X-ray / reports saath laayein. Sujan ya tez dard ho to reception ko pehle bata dein.',
  },
  eye: {
    label: 'Eye Specialist', emoji: '👁️',
    defaults: { avg_default_min: 15, slot_min: 30, buffer_min: 15 },
    reasons: ['Eye checkup', 'Glasses power', 'Red / itchy eyes', 'Diabetic eye check', 'Cataract consult', 'Post-surgery follow-up', 'Contact lens'],
    instructions: 'Aankh mein dilation drops daale ja sakte hain – 3-4 ghante tak dhundhla dikh sakta hai, isliye khud drive karke na aayein aur saath mein kisi ko laayein. Purane chashme / contact lens aur reports saath laayein.',
  },
  skin: {
    label: 'Skin Specialist', emoji: '🧴',
    defaults: { avg_default_min: 10, slot_min: 30, buffer_min: 10 },
    reasons: ['Acne / pimples', 'Hair fall', 'Rash / allergy', 'Pigmentation', 'Fungal infection', 'Procedure follow-up'],
    instructions: 'Chehre / problem wali jagah pe makeup ya cream lagakar na aayein. Abhi use ho rahi creams aur dawaiyan saath laayein.',
  },
  pediatric: {
    label: 'Child Specialist', emoji: '🧸',
    defaults: { avg_default_min: 10, slot_min: 30, buffer_min: 10 },
    reasons: ['Fever', 'Vaccination', 'Cough & cold', 'Stomach problem', 'Growth check', 'Follow-up'],
    instructions: 'Vaccination card aur bachche ki pichli prescription saath laayein. Ek extra kapda aur paani ki bottle rakh lein.',
  },
  ent: {
    label: 'ENT Specialist', emoji: '👂',
    defaults: { avg_default_min: 10, slot_min: 30, buffer_min: 10 },
    reasons: ['Ear pain', 'Hearing problem', 'Sinus / blocked nose', 'Throat pain', 'Tonsils', 'Follow-up'],
    instructions: 'Purani reports (audiometry / X-ray / CT) aur chal rahi dawaiyan saath laayein.',
  },
  gynae: {
    label: 'Gynaecologist', emoji: '🌸',
    defaults: { avg_default_min: 12, slot_min: 30, buffer_min: 10 },
    reasons: ['Consultation', 'Pregnancy checkup', 'Ultrasound review', 'Period problem', 'Follow-up'],
    instructions: 'Pichli reports, ultrasound aur prescription saath laayein. Pregnancy checkup ke liye ANC card laayein.',
  },
  physio: {
    label: 'Physiotherapist', emoji: '🦵',
    defaults: { avg_default_min: 30, slot_min: 30, buffer_min: 10 },
    reasons: ['New assessment', 'Therapy session', 'Back pain', 'Neck / shoulder pain', 'Knee pain', 'Post-surgery rehab'],
    instructions: 'Dheele, aaramdaayak kapde pehen kar aayein. X-ray / MRI reports saath laayein.',
  },
};

const typeOf = (key) => SPECIALTIES[key] || SPECIALTIES.general;

// What the patient side needs about a doctor's clinic type
function specialtyInfo(d) {
  const key = SPECIALTIES[d.clinic_type] ? d.clinic_type : 'general';
  const s = SPECIALTIES[key];
  return { type: key, label: s.label, emoji: s.emoji, reasons: s.reasons, instructions: (d.visit_instructions || '').trim() || s.instructions };
}

function list() {
  return Object.entries(SPECIALTIES).map(([key, s]) => ({ key, label: s.label, emoji: s.emoji, defaults: s.defaults, reasons: s.reasons, instructions: s.instructions }));
}

module.exports = { SPECIALTIES, typeOf, specialtyInfo, list };
