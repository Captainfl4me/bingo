'use strict';

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data.json();
  } catch {}
  if (!payload || typeof payload !== 'object') payload = {};

  const title = typeof payload.title === 'string' ? payload.title : 'Bingo partagé';
  const options = {
    body: typeof payload.body === 'string' ? payload.body : 'Ouvrez la grille pour voir les nouveautés.',
    tag: typeof payload.tag === 'string' ? payload.tag : 'bingo',
    data: { url: typeof payload.url === 'string' ? payload.url : '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const value = event.notification.data && event.notification.data.url;
    let target;
    try {
      target = new URL(typeof value === 'string' ? value : '/', self.location.origin);
    } catch {
      return;
    }
    if (
      target.origin !== self.location.origin
      || (target.pathname !== '/' && !target.pathname.startsWith('/p/'))
    ) {
      return;
    }

    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((client) => client.url === target.href);
    if (existing) {
      await existing.focus();
      return;
    }
    await self.clients.openWindow(target.href);
  })());
});
