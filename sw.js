/**
 * EVO AMP Offline PWA Service Worker
 * Precaches all HTML, CSS, ES modules, AudioWorklets, built-in IR WAVs, and icons
 * so the guitar amp works completely offline on Galaxy Tab Chrome.
 */

const CACHE_NAME = 'evo-amp-pwa-v3';

const PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './src/app.js',
  './src/audio-engine.js',
  './src/ir-store.js',
  './src/knob.js',
  './src/native-engine.js',
  './src/presets.js',
  './src/test-di-synth.js',
  './src/tuner.js',
  './worklets/amp-processor.js',
  './worklets/limiter-processor.js',
  './worklets/noise-gate-processor.js',
  './worklets/yin-tuner-processor.js',
  './irs/1x12-blues-open.wav',
  './irs/4x12-metal-v30.wav',
  './icons/favicon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Same-origin app shell, AudioWorklets, and IR WAVs: cache-first for zero offline latency
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(request, { ignoreSearch: true }).then((cached) => {
        const networkPromise = fetch(request)
          .then((resp) => {
            if (resp && resp.status === 200) {
              const copy = resp.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return resp;
          })
          .catch(() => cached);

        return cached || networkPromise;
      })
    );
    return;
  }

  // Optional Google Fonts: network-first with graceful cache fallback
  if (url.hostname.includes('fonts.googleapis.com') || url.hostname.includes('fonts.gstatic.com')) {
    event.respondWith(
      fetch(request)
        .then((resp) => {
          if (resp && resp.status === 200) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return resp;
        })
        .catch(() => caches.match(request))
    );
  }
});
