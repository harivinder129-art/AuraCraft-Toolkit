const CACHE_NAME = 'pictopdf-v98';

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css?v=144',
  './js/app.js?v=126',
  './js/modules/state.js?v=92',
  './js/modules/blobVault.js?v=90',
  './js/modules/mediaHelpers.js?v=99',
  './js/modules/heic.js?v=99',
  './js/modules/compression.js?v=99',
  './js/modules/pdfExport.js?v=99',
  './js/modules/editor.js?v=103',
  './js/modules/workspaceUI.js?v=108',
  './js/modules/intake.js?v=119',
  './assets/favicon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './lib/lucide.min.js',
  './lib/jspdf.umd.min.js',
  './lib/jszip.min.js'
];

const OPTIONAL_ASSETS = [
  './lib/pdfium-render-worker.js?v=2',
  './lib/pdfium-fast.js?v=2',
  './lib/pdfium-fast.wasm?v=2',
  './lib/pdf.min.js',
  './lib/pdf.worker.min.js',
  './lib/pdf-render-worker.js?v=4',
  './lib/heic-webcodecs.js?v=63',
  './lib/heic-simd-dec.js?v=63',
  './lib/heic-simd-dec.wasm?v=63',
  './lib/libheif.js?v=63',
  './lib/libheif.wasm?v=63',
  './lib/heic-worker.js?v=64'
];

const ASSETS_TO_CACHE = [...CORE_ASSETS, ...OPTIONAL_ASSETS];
const ESSENTIAL_SHELL_ASSETS = [
  './index.html',
  './css/styles.css?v=144',
  './js/app.js?v=126'
];

// Heavy vendor/WASM/worker binaries and ?v= versioned modules stay immutable per URL,
// so reusing an existing cache hit avoids re-downloading ~10+ MB on every SW version bump.
const IMMUTABLE_HEAVY_ASSETS = new Set([
  ...OPTIONAL_ASSETS,
  './lib/lucide.min.js',
  './lib/jspdf.umd.min.js',
  './lib/jszip.min.js',
  './assets/favicon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png'
]);

function isImmutableAssetUrl(url) {
  return IMMUTABLE_HEAVY_ASSETS.has(url) || url.includes('?v=');
}

async function cacheSingleAsset(cache, url) {
  if (isImmutableAssetUrl(url)) {
    const existingMatch = await caches.match(url);
    if (existingMatch) {
      await cache.put(url, existingMatch);
      return true;
    }
  }

  try {
    const fetchOpts = isImmutableAssetUrl(url) ? { cache: 'default' } : { cache: 'reload' };
    const response = await fetch(new Request(url, fetchOpts));
    if (response && response.ok && (response.type === 'basic' || response.type === 'cors')) {
      await cache.put(url, response.clone());
      return true;
    }
  } catch (_) {
    // Fall through to prior cache preservation if network failed mid-install
  }

  const priorMatch = await caches.match(url);
  if (priorMatch) {
    await cache.put(url, priorMatch);
    return true;
  }
  return false;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    const coreResults = await Promise.allSettled(
      CORE_ASSETS.map((url) => cacheSingleAsset(cache, url))
    );

    // Fail install only if essential app-shell files could not be cached at all
    for (const essentialUrl of ESSENTIAL_SHELL_ASSETS) {
      const idx = CORE_ASSETS.indexOf(essentialUrl);
      const ok = coreResults[idx] && coreResults[idx].status === 'fulfilled' && coreResults[idx].value === true;
      if (!ok) {
        throw new Error(`Failed to precache essential offline asset: ${essentialUrl}`);
      }
    }

    // Cache heavy HEIC WASM decoders best-effort so mobile hiccups never block offline install
    await Promise.allSettled(
      OPTIONAL_ASSETS.map((url) => cacheSingleAsset(cache, url))
    );

    await self.skipWaiting();
  })());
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

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  } else if (data.type === 'GET_CACHE_STATUS' && event.ports && event.ports[0]) {
    caches.open(CACHE_NAME)
      .then((cache) => cache.keys())
      .then((keys) => {
        event.ports[0].postMessage({
          cacheName: CACHE_NAME,
          cachedCount: keys.length,
          totalCount: ASSETS_TO_CACHE.length
        });
      })
      .catch(() => {
        event.ports[0].postMessage({
          cacheName: CACHE_NAME,
          cachedCount: 0,
          totalCount: ASSETS_TO_CACHE.length
        });
      });
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  let requestUrl;
  try {
    requestUrl = new URL(event.request.url);
  } catch (_) {
    return;
  }

  if (requestUrl.protocol !== 'http:' && requestUrl.protocol !== 'https:') return;
  if (requestUrl.origin !== self.location.origin) return;

  if (event.request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const networkResponse = await fetch(event.request);
        if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
          const cache = await caches.open(CACHE_NAME);
          await cache.put('./index.html', networkResponse.clone());
        }
        return networkResponse;
      } catch (_) {
        const cachedShell = (await caches.match(event.request)) || (await caches.match('./index.html'));
        if (cachedShell) return cachedShell;
        return new Response(
          '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>PicToPDF Offline</title></head><body style="font-family:system-ui,sans-serif;padding:2rem;background:#0b0b0d;color:#f5f5f7;"><h1>PicToPDF is Offline</h1><p>Please reconnect once to complete offline caching, then reload.</p></body></html>',
          { status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'text/html; charset=utf-8' } }
        );
      }
    })());
    return;
  }

  event.respondWith((async () => {
    const exactMatch = await caches.match(event.request);
    if (exactMatch) return exactMatch;

    try {
      const networkResponse = await fetch(event.request);
      if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
        const clone = networkResponse.clone();
        caches.open(CACHE_NAME)
          .then((cache) => cache.put(event.request, clone))
          .catch(() => { });
      }
      return networkResponse;
    } catch (_) {
      const looseMatch = await caches.match(event.request, { ignoreSearch: true });
      if (looseMatch) return looseMatch;
      return new Response('Offline resource unavailable', {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    }
  })());
});