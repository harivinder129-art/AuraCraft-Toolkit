const CACHE_NAME = 'pictopdf-v35';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './css/styles.css?v=97',
  './js/app.js?v=92',
  './js/modules/state.js?v=87',
  './js/modules/theme.js?v=87',
  './js/modules/blobVault.js?v=86',
  './js/modules/mediaHelpers.js?v=92',
  './js/modules/heic.js?v=92',
  './js/modules/compression.js?v=92',
  './js/modules/pdfExport.js?v=92',
  './js/modules/editor.js?v=92',
  './js/modules/workspaceUI.js?v=93',
  './js/modules/intake.js?v=93',
  './manifest.json',
  './assets/favicon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './lib/lucide.min.js',
  './lib/heic-webcodecs.js?v=63',
  './lib/heic-simd-dec.js?v=63',
  './lib/heic-simd-dec.wasm?v=63',
  './lib/libheif.js?v=63',
  './lib/libheif.wasm?v=63',
  './lib/jspdf.umd.min.js',
  './lib/pdf.min.js',
  './lib/jszip.min.js',
  './lib/pdf.worker.min.js',
  './lib/heic-worker.js?v=64'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS_TO_CACHE))
      .then(() => self.skipWaiting())
      .catch((err) => console.log('PWA cache prefetch note:', err))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (!event.request.url.startsWith('http')) return;
  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
      });
    })
  );
});