// Service worker for the installed arcade app. Its scope is the whole site, so
// it also controls the games under /<repo>/. Games must not register their own
// service worker: one at /<repo>/ would take that path over from this one.
//
// Offline play: while it's open and online, the arcade page stores a copy of
// every game (offline.js). This worker serves those copies:
// - pages: network first (so updates arrive), the stored copy when offline,
//   the offline page if there's none;
// - the site's other files: the same, network first (so a change never shows
//   up a visit late), the stored copy when offline;
// - Google Fonts: the stored copy, else the network;
// - anything else (PeerJS, the relay, analytics) is left alone.
// Requests made with cache: 'reload' (offline.js storing games) always go to
// the network, so the copies stored are the latest.
const SHELL = 'arcade-shell-v3';
const FONTS = 'arcade-fonts';
const OFFLINE = '/offline.html';
const SHELL_FILES = ['/', '/style.css', '/arcade.js', '/offline.js', '/icon.svg', '/favicon-32.png', '/apple-touch-icon.png', '/manifest.webmanifest', OFFLINE];
// A game's files live in their own cache (offline.js replaces it whole when
// the game changes, so old builds with hashed file names don't pile up).
const gameCache = (path) => `arcade-game:${path}`;
const KEEP = (key) => key === SHELL || key === FONTS || key.startsWith('arcade-game:');

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(SHELL_FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (!KEEP(key)) await caches.delete(key);
      // Start the page request while the worker boots, so pages don't wait on it.
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
    })(),
  );
});

// Which cache a same-origin URL belongs to: its game's, or the arcade shell's.
async function cacheFor(url) {
  const first = url.pathname.split('/')[1];
  if (first && !first.includes('.')) {
    const name = gameCache(`/${first}/`);
    if (await caches.has(name)) return caches.open(name);
  }
  return caches.open(SHELL);
}

// Network first, keeping a copy. If there's a stored copy and the network
// fails, or hasn't answered after a few seconds (plane Wi-Fi that's "on" but
// goes nowhere), the stored copy instead.
const PATIENCE_MS = 4000;
async function networkFirst(event, url, fallback) {
  const req = event.request;
  const network = (async () => {
    const res = (event.preloadResponse && (await event.preloadResponse)) || (await fetch(req));
    if (res.ok) (await cacheFor(url)).put(req, res.clone());
    return res;
  })();
  const stored = await caches.match(req, { ignoreSearch: true });
  if (!stored) return network.catch(async () => (fallback && (await caches.match(fallback))) || Response.error());
  event.waitUntil(network.catch(() => {}));
  const late = new Promise((resolve) => setTimeout(() => resolve(stored), PATIENCE_MS));
  return Promise.race([network.catch(() => stored), late]);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    if (url.origin !== location.origin) return;
    event.respondWith(networkFirst(event, url, OFFLINE));
    return;
  }

  if (url.origin === location.origin) {
    if (req.cache === 'reload') return; // straight to the network (offline.js storing games)
    event.respondWith(networkFirst(event, url, null));
    return;
  }

  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(FONTS);
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      })(),
    );
  }
});
