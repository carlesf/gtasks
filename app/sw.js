// Caches the app shell so it opens instantly and offline. Task data is not
// handled here. The deploy workflow replaces __BUILD__, which triggers updates.
const CACHE = 'gtasks-__BUILD__';
const SHELL = ['./', 'app.css', 'manifest.webmanifest', 'js/main.js', 'js/config.js', 'js/auth.js', 'js/api.js',
  'js/store.js', 'js/dates.js', 'icons/icon.svg', 'icons/icon-192.png'];
const dev = self.location.hostname === 'localhost';

self.addEventListener('install', (e) => e.waitUntil((async () => {
  const c = await caches.open(CACHE);
  await c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })));
  await self.skipWaiting();
})()));

self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k.startsWith('gtasks-') && k !== CACHE) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const key = e.request.mode === 'navigate' ? './' : e.request;
    const cached = await c.match(key);
    if (!dev) return cached || fetch(e.request);
    try { const r = await fetch(e.request); if (r.ok) await c.put(key, r.clone()); return r; } // localhost: always fresh
    catch { return cached || Response.error(); }
  })());
});
