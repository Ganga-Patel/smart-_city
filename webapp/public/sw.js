/**
 * Smart City Command Center — Service Worker
 * Enables PWA installability and safe offline caching for core shell assets.
 * Live APIs (/api/*), SSE streams, and external feeds always hit the network.
 */

const CACHE_NAME = 'smartcity-pwa-v4';

const CORE_ASSETS = [
  '/',
  '/manifest.json',
  '/css/style.css',
  '/js/nav.js',
  '/js/bento-kpi.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
  '/logo/logo-dark-square.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      await Promise.allSettled(
        CORE_ASSETS.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => null)
        )
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept cross-origin feeds (Firebase, Open-Meteo, Mappls, OSM, CDNs)
  if (url.origin !== self.location.origin) return;

  // Never cache live API routes, SSE streams, or the service worker itself
  const accept = request.headers.get('accept') || '';
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname === '/sw.js' ||
    accept.includes('text/event-stream')
  ) {
    return;
  }

  // HTML page navigations: network-first, fall back to cached page or "/"
  if (request.mode === 'navigate' || accept.includes('text/html')) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          return cached || (await caches.match('/')) || Response.error();
        })
    );
    return;
  }

  // Same-origin static assets (CSS, JS, icons, logos): stale-while-revalidate
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});
