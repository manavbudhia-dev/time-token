// Service worker: shows alerts and the "live" visit card even when the app is closed.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'Clinic', body: event.data && event.data.text() }; }

  if (data.live) {
    // One card per token, replaced in place. Silent, so it doesn't buzz on every small change.
    const actions = !data.final && !data.arrived ? [{ action: 'checkin', title: "✅ I've reached" }] : [];
    event.waitUntil(self.registration.showNotification(data.title || 'Your visit', {
      body: data.body || '',
      icon: '/icon.svg',
      badge: '/icon.svg',
      tag: `live-${data.tokenId}`,
      renotify: false,
      silent: true,
      requireInteraction: !data.final,           // stays on screen until the visit is over
      actions,
      data: { url: data.url || '/', tokenId: data.tokenId, key: data.key, live: true },
    }));
    return;
  }

  event.waitUntil(self.registration.showNotification(data.title || 'Clinic token', {
    body: data.body || '',
    icon: '/icon.svg',
    badge: '/icon.svg',
    tag: `tok-${data.tokenId}-${data.type}`,
    renotify: true,
    requireInteraction: data.type === 'your_turn',
    vibrate: [300, 150, 300],
    data: { url: data.url || '/' },
  }));
});

async function openApp(url) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const w of wins) { if ('focus' in w) { try { await w.navigate(url); } catch { /* cross-origin */ } return w.focus(); } }
  return self.clients.openWindow(url);
}

self.addEventListener('notificationclick', (event) => {
  const n = event.notification;
  const d = n.data || {};
  if (event.action === 'checkin' && d.tokenId && d.key) {
    // "I've reached" straight from the lock screen, without opening the app
    event.waitUntil(fetch(`/api/tokens/${d.tokenId}/checkin`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: d.key }),
    }).then((r) => self.registration.showNotification(n.title, {
      body: r.ok ? "✅ Checked in – we'll call you when it's your turn." : 'Could not check in – please tell the reception.',
      icon: '/icon.svg', badge: '/icon.svg', tag: n.tag, renotify: false, silent: true, requireInteraction: true, data: d,
    })).catch(() => openApp(d.url || '/')));
    return;
  }
  n.close();
  // opening the app also runs the location check (auto check-in when you're at the clinic)
  event.waitUntil(openApp(d.url || '/'));
});
