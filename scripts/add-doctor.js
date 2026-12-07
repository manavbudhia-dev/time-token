// Usage: npm run add-doctor -- "Dr. Mehta" "Pediatrician" 4321
require('dotenv').config({ quiet: true });
process.env.TZ = process.env.TZ || 'Asia/Kolkata';
const queue = require('../src/queue');
const [name, specialty, pin] = process.argv.slice(2);
if (!name || !pin) { console.log('Usage: npm run add-doctor -- "<name>" "<specialty>" <pin>'); process.exit(1); }
const d = queue.createDoctor({ name, specialty, pin });
console.log(`Added ${d.name} (id ${d.id}). Log in at /doctor.html and set timings in Settings.`);
