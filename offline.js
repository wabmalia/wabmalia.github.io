// Offline play: while the arcade is open and online, store a copy of every
// game on the tiles, so it opens later with no connection (a plane, a tunnel).
// The page does the storing itself, in the background, rather than the
// service worker: the page stays alive while it's open, and it works whatever
// worker version is running. sw.js then serves these copies when offline.
//
// For each game: its page, every file that page points to (scripts, styles,
// preloads, icons), its Google Fonts, and any extra pages (Sinkhole's editor).
// Each game is stored complete or not at all, in its own cache, replaced as a
// whole when it changes, so old builds don't pile up.
(() => {
  if (!('caches' in window) || !('serviceWorker' in navigator)) return;

  const FONTS = 'arcade-fonts';
  const gameCache = path => `arcade-game:${path}`;
  const EXTRA = { '/sinkhole/': ['editor/'] };
  const status = document.getElementById('offline-status');

  function show(text, done) {
    if (!status) return;
    status.textContent = text;
    status.hidden = false;
    status.classList.toggle('done', !!done);
    if (done) setTimeout(() => (status.hidden = true), 4000);
  }

  // Every local file a page points to, and its Google Fonts stylesheets (not
  // the bare https://fonts.googleapis.com of a preconnect).
  function refs(html, base) {
    const out = new Set();
    for (const [, url] of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
      const abs = new URL(url, base);
      const fontCss = abs.hostname === 'fonts.googleapis.com' && abs.pathname.startsWith('/css');
      if (abs.origin === location.origin || fontCss) out.add(abs.href);
    }
    return [...out];
  }

  // Straight from the network ("reload": past the browser's cache and sw.js's copy).
  const fresh = url => fetch(url, { cache: 'reload' });

  async function storeFonts(cssUrl) {
    const fonts = await caches.open(FONTS);
    if (await fonts.match(cssUrl)) return;
    const css = await fetch(cssUrl);
    if (!css.ok) return;
    const text = await css.clone().text();
    for (const [, f] of text.matchAll(/url\((https:\/\/fonts\.gstatic\.com\/[^)]+)\)/g)) {
      if (await fonts.match(f)) continue;
      const font = await fetch(f);
      if (font.ok) await fonts.put(f, font);
    }
    await fonts.put(cssUrl, css);
  }

  async function storeGame(game) {
    const base = new URL(game, location.origin);
    const files = new Map(); // url -> Response
    for (const page of ['', ...(EXTRA[game] || [])]) {
      const pageUrl = new URL(page, base).href;
      const res = await fresh(pageUrl);
      if (!res.ok) throw new Error(`${pageUrl}: ${res.status}`);
      const html = await res.clone().text();
      files.set(pageUrl, res);
      for (const ref of refs(html, pageUrl)) {
        const u = new URL(ref);
        if (u.origin !== location.origin) {
          await storeFonts(u.href).catch(() => {});
          continue;
        }
        // Only this game's own files: not the arcade's (its "back" link), not
        // other pages (folders).
        if (!u.pathname.startsWith(base.pathname) || u.pathname.endsWith('/') || files.has(u.href)) continue;
        const r = await fresh(u.href);
        if (!r.ok) throw new Error(`${u.href}: ${r.status}`);
        files.set(u.href, r);
      }
    }
    // All of it came: swap the game's copy for this one.
    await caches.delete(gameCache(game));
    const cache = await caches.open(gameCache(game));
    await Promise.all([...files].map(([url, res]) => cache.put(url, res)));
  }

  async function storeAll() {
    if (!navigator.onLine) return;
    const games = ['/', ...[...document.querySelectorAll('.tile')].map(t => new URL(t.href).pathname)];
    let done = 0;
    let failed = 0;
    show(`Saving games for offline… 0/${games.length}`);
    for (const game of games) {
      try {
        await storeGame(game);
      } catch {
        failed++;
      }
      done++;
      show(`Saving games for offline… ${done}/${games.length}`);
    }
    if (failed) show(`${failed} game${failed > 1 ? 's' : ''} couldn't be saved for offline`, true);
    else show('Ready to play offline', true);
  }

  // Once the page has settled, so it never slows the cabinet's intro.
  window.addEventListener('load', () => setTimeout(storeAll, 1200));
})();
