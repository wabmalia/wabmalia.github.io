// Service worker for the installed arcade app. Its scope is the whole site, so
// it also controls the games under /<repo>/. Games must not register their own
// service worker: one at /<repo>/ would take that path over from this one.
//
// Offline play: while online, the arcade page asks this worker to store each
// game (`warm`, below): its page, every file that page points to, and its
// Google Fonts. Then:
// - pages: network first (so updates arrive), the stored copy when offline,
//   the offline page if there's none;
// - the site's other files: the stored copy if there is one, refreshed in the
//   background; otherwise the network, keeping a copy;
// - Google Fonts: the stored copy, else the network;
// - anything else (PeerJS, the relay, analytics) is left alone.
const SHELL = 'arcade-shell-v2';
const FONTS = 'arcade-fonts';
const OFFLINE = '/offline.html';
const SHELL_FILES = ['/', '/style.css', '/arcade.js', '/icon.svg', '/favicon-32.png', '/apple-touch-icon.png', '/manifest.webmanifest', OFFLINE];
// A game's files live in their own cache, rebuilt on each warm, so old builds
// (hashed file names) don't pile up.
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const res = (await event.preloadResponse) || (await fetch(req));
          if (res.ok && url.origin === location.origin) {
            const cache = await cacheFor(url);
            cache.put(req, res.clone());
          }
          return res;
        } catch {
          return (await caches.match(req, { ignoreSearch: true })) || (await caches.match(OFFLINE)) || Response.error();
        }
      })(),
    );
    return;
  }

  if (url.origin === location.origin) {
    event.respondWith(
      (async () => {
        const hit = await caches.match(req, { ignoreSearch: true });
        const fresh = fetch(req)
          .then(async (res) => {
            if (res.ok) (await cacheFor(url)).put(req, res.clone());
            return res;
          })
          .catch(() => null);
        if (hit) {
          event.waitUntil(fresh);
          return hit;
        }
        return (await fresh) || Response.error();
      })(),
    );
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

// Store whole games for offline play. The page sends { type: 'warm', games:
// ['/squared/', '/sinkhole/', ...], extra: { '/sinkhole/': ['editor/'] } }.
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'warm') return;
  const { games = [], extra = {} } = event.data;
  event.waitUntil(Promise.all(games.map((g) => warm(g, extra[g] ?? []).catch(() => {}))));
});

// Every local file a page points to (scripts, styles, preloads, icons), and
// its Google Fonts stylesheets.
function refs(html, base) {
  const out = new Set();
  for (const [, url] of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
    const abs = new URL(url, base);
    // (Not the bare https://fonts.googleapis.com of a preconnect: only stylesheets.)
    const fontCss = abs.hostname === 'fonts.googleapis.com' && abs.pathname.startsWith('/css');
    if (abs.origin === location.origin || fontCss) out.add(abs.href);
  }
  return [...out];
}

async function warm(game, pages) {
  const base = new URL(game, location.origin);
  const fresh = await caches.open(`${gameCache(game)}#new`);
  const fonts = await caches.open(FONTS);
  for (const page of ['', ...pages]) {
    const pageUrl = new URL(page, base);
    const res = await fetch(pageUrl, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`${pageUrl}: ${res.status}`);
    const html = await res.clone().text();
    await fresh.put(pageUrl, res);
    for (const ref of refs(html, pageUrl)) {
      // One file that won't come doesn't stop the rest.
      try {
        await store(ref, base, fresh, fonts);
      } catch {}
    }
  }
  // Swap in the complete new copy only once it's all there.
  const name = gameCache(game);
  await caches.delete(name);
  const target = await caches.open(name);
  for (const req of await fresh.keys()) await target.put(req, await fresh.match(req));
  await caches.delete(`${gameCache(game)}#new`);
}

// Store one file a game page points to: a file of the game, or a Google Fonts
// stylesheet and the font files it lists.
async function store(ref, base, fresh, fonts) {
  const u = new URL(ref);
  if (u.origin === location.origin) {
    // Only this game's files: not the arcade's (its "back" link), not other
    // pages (folders), not the page itself.
    if (!u.pathname.startsWith(base.pathname) || u.pathname.endsWith('/')) return;
    const r = await fetch(u, { cache: 'no-cache' });
    if (r.ok) await fresh.put(u, r);
  } else if (!(await fonts.match(u))) {
    // A Google Fonts stylesheet, then the font files it lists.
    const css = await fetch(u);
    if (!css.ok) return;
    const text = await css.clone().text();
    await fonts.put(u, css);
    for (const [, f] of text.matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g)) {
      if (await fonts.match(f)) continue;
      const font = await fetch(f);
      if (font.ok) await fonts.put(f, font);
    }
  }
}
