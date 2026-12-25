/* Court Piece service worker v50.
   Game page + sockets are NETWORK-FIRST / never cached, so a new
   version is never masked by a stale cache. Only PWA shell assets
   (manifest + icons) are cached. Bump CACHE on shell changes. */
const CACHE = 'court-piece-shell-v50';
const SHELL = ['/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/socket.io/')) return; // live game traffic
  if (SHELL.includes(url.pathname)) {
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
    return;
  }
  // Everything else (page, versioned links): network first, cache only
  // as an offline fallback for the shell page.
  e.respondWith(fetch(e.request).catch(() => caches.match('/')));
});
