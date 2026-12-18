self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = {}; }
  const title = data.title || 'Applantics LiveChat';
  const options = {
    body: data.body || 'You have a new chat update.',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    // Same chat = same tag, so a newer alert replaces the older one instead of stacking duplicates (still plays the sound).
    tag: data.tag || (data.conversationId ? `conversation-${data.conversationId}` : 'applantics'),
    renotify: true,
    data: { url: data.url || '/app' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.url || '/app';
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = windows.find((w) => new URL(w.url).pathname.startsWith('/app'));
    if (existing) {
      try {
        const navigated = await existing.navigate(target);
        if (navigated) return navigated.focus();
      } catch { /* tab not controlled by this worker: fall through */ }
      try { return await existing.focus(); } catch { /* ignore */ }
    }
    return clients.openWindow(target);
  })());
});
