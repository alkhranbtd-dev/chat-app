self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  // الصور تُحفظ في الهاتف فتظهر فورًا في المرة التالية
  if (e.request.method === 'GET' && e.request.destination === 'image' && !u.search && u.pathname.includes('/storage/v1/object/public/media/')) {
    return e.respondWith(caches.open('athar-img').then(async c => {
      const hit = await c.match(u.href); if (hit) return hit;
      const r = await fetch(u.href, { mode: 'cors' });
      if (r.ok) { await c.put(u.href, r.clone()); const keys = await c.keys(); if (keys.length > 150) await c.delete(keys[0]); }
      return r;
    }).catch(() => fetch(e.request)));
  }
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/socket.io/socket') === false && u.pathname.startsWith('/socket.io')) return;
  // ملفات التطبيق تُعرض فورًا من النسخة المحفوظة وتتحدث في الخلفية
  if (/^\/($|index\.html|app\.js|style\.css|manifest\.json|icon-|card\d|socket\.io\/socket)/.test(u.pathname)) {
    const fresh = fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open('athar').then(c => c.put(e.request, copy)); } return r; });
    e.waitUntil(fresh.catch(() => {}));
    return e.respondWith(caches.match(e.request).then(hit => hit || fresh));
  }
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); caches.open('athar').then(c => c.put(e.request, copy)); }
    return r;
  }).catch(async () => (await caches.match(e.request)) || Response.error()));
});
self.addEventListener('push', e => {
  const d = e.data.json();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(w => w.some(c => c.focused) ? null :
    self.registration.showNotification(d.title, { body: d.body, icon: '/icon-192.png', tag: d.convId, renotify: true, dir: 'rtl', requireInteraction: d.body === 'مكالمة واردة', vibrate: d.body === 'مكالمة واردة' ? [500, 300, 500, 300, 500] : [200] })));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(w => w[0] ? w[0].focus() : clients.openWindow('/')));
});
