// sw.js — Offline-First Service Worker for GPS Speedometer PWA

// Bump this version whenever APP_SHELL_ASSETS changes to force a clean re-install.
const CACHE_NAME = 'gps-speedometer-m3-v4';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/m3-tokens.css',
  './css/styles.css',
  './js/app.js',
  './js/telemetry-engine.js',
  './js/alerts.js',
  './js/charts.js',
  './js/wake-lock.js',
  './js/simulator.js',
  './assets/icon-192.svg',
  './assets/icon-512.svg',
  './assets/icon-maskable-512.svg',
  './assets/apple-touch-icon.png'
];

// Only paths inside the SW scope are handled (on GitHub Pages the origin is shared by every
// repository of the account, so the origin check alone is not sufficient).
const SCOPE_PATH = new URL(self.registration ? self.registration.scope : './', self.location).pathname;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
          return null;
        })
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE_PATH)) return;

  const isNavigation = event.request.mode === 'navigate';

  // Stale-while-revalidate: serve from cache instantly (works offline / with weak signal),
  // while refreshing the cached copy in the background so deployed updates are picked up
  // on the next launch instead of being pinned to the first-installed version forever.
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Navigations ignore the query string (e.g. ?demo=1) so they hit the cached shell and
      // don't create a new cache entry per distinct URL.
      const cacheKey = isNavigation ? './index.html' : event.request;
      const cachedResponse = await cache.match(cacheKey, { ignoreSearch: isNavigation });

      const networkFetch = fetch(event.request)
        .then((networkResponse) => {
          if (
            networkResponse &&
            networkResponse.status === 200 &&
            networkResponse.type === 'basic' &&
            !networkResponse.redirected &&
            !isNavigation
          ) {
            return cache.put(event.request, networkResponse.clone()).then(() => networkResponse);
          }
          if (
            isNavigation &&
            networkResponse &&
            networkResponse.status === 200 &&
            !networkResponse.redirected
          ) {
            return cache.put('./index.html', networkResponse.clone()).then(() => networkResponse);
          }
          return networkResponse;
        })
        .catch(() => null);

      if (cachedResponse) {
        event.waitUntil(networkFetch);
        return cachedResponse;
      }

      const networkResponse = await networkFetch;
      if (networkResponse) return networkResponse;

      // Offline fallback: only navigations get the app shell. Returning HTML for a failed
      // script/style request would just produce a confusing MIME-type error.
      if (isNavigation) {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      return Response.error();
    })
  );
});
