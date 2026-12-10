const cacheName = 'swish-shell-v7';
const assets = ['/', '/index.html', '/app.html', '/manifest.webmanifest', '/src/domain.mjs', '/src/demo.mjs', '/src/basketball.svg', '/src/swish_background.jpeg', '/src/icon-192.png', '/src/icon-512.png', '/src/icon.svg'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== cacheName).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(cacheName).then(cache => cache.put(url.pathname === '/' ? '/' : url.pathname, copy));
      }
      return response;
    }).catch(async () => {
      const cached = await caches.match(url.pathname === '/' ? '/' : url.pathname);
      return cached || caches.match('/');
    }));
    return;
  }
  event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
    if (response.ok) caches.open(cacheName).then(cache => cache.put(request, response.clone()));
    return response;
  })));
});
