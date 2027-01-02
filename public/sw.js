/* Court Piece service worker v52.
   Game page + sockets are NETWORK-FIRST / never cached, so a new
   version is never masked by a stale cache. Only PWA shell assets
   (manifest + icons) are cached. Bump CACHE on shell changes. */
const CACHE = 'court-piece-shell-v98';
const SHELL = ['/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png'];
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
  // Everything else (page, versioned links): network first, so a new
  // build is never masked. v95: keep the last good '/' as the offline
  // fallback (previously matched a cache entry that was never stored).
  e.respondWith(fetch(e.request).then((res) => {
    if (url.pathname === '/' && res.ok) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => {});
    }
    return res;
  }).catch(() => caches.match('/')));
});
