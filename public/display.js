const socket = io();
const doctorId = Number(new URLSearchParams(location.search).get('doctor') || 1);
let last = null;
api('/api/config').then((c) => { $('#clinic').textContent = c.clinicName; });
socket.on('connect', () => socket.emit('watch_doctor', doctorId));
socket.on('state', (s) => {
  if (s.doctor.id !== doctorId) return;
  $('#doc').textContent = s.doctor.name;
  const n = s.current ? String(s.current.number) : '–';
  if (last !== null && n !== last && n !== '–') {
    const el = $('#num'); el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); beep();
    try { speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(`Token number ${n}`), { lang: 'en-IN' })); } catch {}
  }
  last = n; $('#num').textContent = n;
  $('#status').textContent = s.doctor.status === 'paused' ? `Doctor on break${s.doctor.status_note ? ' – ' + s.doctor.status_note : ''}` : s.doctor.status === 'off' ? 'Doctor not available today' : '';
  $('#next').textContent = s.nextNumbers.length ? `Next: ${s.nextNumbers.join('  ·  ')}` : '';
  $('#avg').textContent = `~${s.avgMin} min / patient · ${s.counts.waiting} waiting`;
});
setInterval(() => { $('#clock').textContent = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }); }, 1000);
setInterval(() => socket.emit('watch_doctor', doctorId), 60000);
document.body.addEventListener('click', () => { document.documentElement.requestFullscreen?.().catch(() => {}); beep(); }, { once: true });
