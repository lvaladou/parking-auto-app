// Minimal offline app-shell cache. No network calls are required at runtime.

const CACHE_NAME = "parking-auto-v4";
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
  // Network-first: always serve the latest version when online, so a new
  // deploy shows up on next reload without needing a CACHE_NAME bump to
  // force it. Falls back to the cached copy only when the network fails
  // (offline), which is all this cache is really for.
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        const clone = res.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return res;
      })
      .catch(() => caches.match(event.request))
  );
});
