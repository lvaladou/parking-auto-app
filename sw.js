// Minimal offline app-shell cache. No network calls are required at runtime —
// zone data lives in localStorage after the first load.

const CACHE_NAME = "parking-auto-v2";
const ASSETS = [
  "./",
  "index.html",
  "simulate.html",
  "manifest.webmanifest",
  "css/style.css",
  "js/geo.js",
  "js/engine.js",
  "js/store.js",
  "js/app.js",
  "js/simulate.js",
  "data/zones-sample.json",
  "icons/icon.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request)
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          return res;
        })
        .catch(() => cached);
    })
  );
});
