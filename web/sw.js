// Keeps the app's own code on the device so it opens without a connection.
// Anything under /api/ (files, listings, uploads) always goes straight to the server and is never stored.
// vite.config.ts fills in the two placeholders at build time.
const CACHE = 'cd-__VERSION__';
const FILES = __FILES__;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'no-cache' })))));
});

// There is deliberately no skipWaiting(): a new version takes over once every tab of the old one is closed.
// Pages come from the network first, so an open tab still gets the new version on reload.
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('cd-') && k !== CACHE).map((k) => caches.delete(k)))),
  );
});

self.addEventListener('fetch', (e) => {
  const { request } = e;
  const { origin, pathname } = new URL(request.url);
  if (request.method !== 'GET' || origin !== location.origin || pathname.startsWith('/api/')) return;
  const key = request.mode === 'navigate' ? '/' : pathname;
  if (!FILES.includes(key)) return;
  const saved = () => caches.open(CACHE).then((c) => c.match(key));
  e.respondWith(
    pathname.startsWith('/assets/') && key !== '/'
      ? saved().then((hit) => hit ?? fetch(request)) // hashed names never change content
      : fetch(request).catch(async (err) => {
          const hit = await saved();
          if (hit) return hit;
          throw err;
        }),
  );
});
