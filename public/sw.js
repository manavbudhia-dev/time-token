// Service worker: shows push alerts even when the app is closed
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'Clinic', body: event.data && event.data.text() }; }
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

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data && event.notification.data.url || '/';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
    for (const w of wins) { if ('focus' in w) { w.navigate(url); return w.focus(); } }
    return self.clients.openWindow(url);
  }));
});
