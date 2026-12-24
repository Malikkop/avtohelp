const CACHE_NAME = 'avto-help-shell-v8.2';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css?v=8.2',
  './app.js?v=8.2',
  './config.js?v=8.2',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith('avto-help-shell-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  // Admin pages need a current connection, never cached administrator UI.
  if (/\/(?:admin\.html|admin\.js|admin\.css)$/.test(url.pathname)) return;

  const isAppFile = /\/(?:index\.html|styles\.css|app\.js|config\.js|manifest\.webmanifest)$/.test(url.pathname)
    || url.pathname.endsWith('/');

  if (isAppFile) {
    // Prefer the newest published site while online; use the cached shell offline.
    event.respondWith(
      fetch(request, { cache: 'no-cache' }).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      }).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(request))
          || (request.mode === 'navigate' ? await cache.match('./index.html') : null)
          || Response.error();
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
      }
      return response;
    }))
  );
});
