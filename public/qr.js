const id = new URLSearchParams(location.search).get('doctor') || 1;
$('#qr').src = `/api/doctors/${id}/checkin-qr.svg`;
api('/api/config').then((c) => { $('#clinic').textContent = c.clinicName; });
api('/api/doctors').then((ds) => { const d = ds.find((x) => String(x.id) === String(id)); if (d) $('#doc').textContent = d.name; });
$('#printBtn').addEventListener('click', () => print());

