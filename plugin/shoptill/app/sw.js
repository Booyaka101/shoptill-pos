// Keeps the till usable offline. The app shell is network-first so a plugin update shows up on the
// next load; hashed build assets and product images are cache-first. The REST API is never cached:
// the app keeps its own data in IndexedDB.
const SHELL = 'shoptill-shell';
const IMAGES = 'shoptill-images';
const MAX_IMAGES = 400;
// Past this a flaky connection is worse than the cached till.
const NAVIGATION_TIMEOUT = 4000;
const scope = self.registration.scope;
const scopeUrl = new URL(scope);
const scopePath = scopeUrl.pathname.replace(/\/+$/, '');
const PREV_ASSETS_KEY = new URL('__shoptill_prev__', scope).href;

const bundleUrls = (html, base) =>
  [...html.matchAll(/(?:src|href)="([^"]+\/assets\/[^"]+)"/g)].map((m) => new URL(m[1], base).href);

const shellExtras = (html, base) => {
  const urls = [];
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\brel=["'](?:manifest|icon|apple-touch-icon)["']/i.test(tag)) continue;
    const href = tag.match(/\bhref=["']([^"']+)["']/i);
    if (href) urls.push(new URL(href[1], base).href);
  }
  return urls;
};

function isTillNavigation(req) {
  if (req.mode !== 'navigate') return false;
  const url = new URL(req.url);
  if (url.origin !== scopeUrl.origin) return false;
  // Plain permalinks serve the till from a query parameter on the home path; never hijack the storefront.
  if (scopeUrl.searchParams.has('shoptill_app') || url.searchParams.has('shoptill_app') || scopePath === '') {
    return url.pathname === scopeUrl.pathname && url.searchParams.get('shoptill_app') === 'index';
  }
  return url.pathname === scopePath || url.pathname === scopeUrl.pathname || url.pathname.startsWith(scopeUrl.pathname);
}

function isStaticShellRequest(req, url) {
  if (url.pathname.includes('/assets/')) return true;
  if (req.destination === 'script' || req.destination === 'style' || req.destination === 'manifest') return true;
  return (
    url.pathname.endsWith('/manifest.webmanifest') ||
    url.searchParams.get('shoptill_app') === 'manifest.webmanifest' ||
    url.pathname.endsWith('/icon.svg') ||
    url.pathname.endsWith('/icon-192.png')
  );
}

async function cacheShell(res) {
  if (!res.ok) throw new Error(`shell ${res.status}`);
  const html = await res.clone().text();
  const bundles = bundleUrls(html, scope);
  // A login page, a maintenance page or a hotel wifi portal must never replace a working till.
  if (!bundles.length || !html.includes('window.SHOPTILL=')) throw new Error('not the till');
  const extras = shellExtras(html, scope);
  const wanted = new Set([...bundles, ...extras]);

  const cache = await caches.open(SHELL);
  const oldRes = await cache.match(scope);
  const oldBundles = oldRes ? bundleUrls(await oldRes.text(), scope) : [];
  const prevRes = await cache.match(PREV_ASSETS_KEY);
  let prevBundles = prevRes ? await prevRes.json().catch(() => []) : [];
  if (!Array.isArray(prevBundles)) prevBundles = [];

  // Preserve the previous build's chunks so already-open tabs keep working until they reload.
  if (oldBundles.length && (oldBundles.length !== bundles.length || oldBundles.some((u, i) => u !== bundles[i]))) {
    prevBundles = oldBundles;
    await cache.put(PREV_ASSETS_KEY, new Response(JSON.stringify(prevBundles), { headers: { 'Content-Type': 'application/json' } }));
  }

  await Promise.all(
    bundles.map(async (url) => {
      if (!(await cache.match(url))) await cache.add(url);
    }),
  );
  await Promise.all(extras.map((url) => cache.add(url).catch(() => {})));
  await cache.put(scope, res);

  const keep = new Set([...wanted, ...prevBundles, scope, PREV_ASSETS_KEY]);
  for (const req of await cache.keys()) {
    if (!keep.has(req.url)) await cache.delete(req);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    fetch(scope, { cache: 'no-store' })
      .then(cacheShell)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.includes('/wp-json/') || url.searchParams.has('rest_route')) return;

  if (isTillNavigation(req)) {
    const network = fetch(req);
    // Extended now: once the cached shell has answered a slow load, it's too late to ask.
    event.waitUntil(network.then((res) => res.ok && cacheShell(res.clone())).catch(() => {}));
    event.respondWith(
      (async () => {
        const shell = await caches.open(SHELL);
        const cached = await shell.match(scope);
        if (!cached) return network;
        const slow = new Promise((resolve) => setTimeout(() => resolve(cached), NAVIGATION_TIMEOUT));
        // A 5xx or a security plugin's block page is no reason to lose a working till.
        // Navigations don't follow redirects in here, so a redirect arrives opaque and the page must still get it.
        const usable = network.then((res) => (res.ok || res.type === 'opaqueredirect' ? res : cached));
        return Promise.race([usable, slow]).catch(() => cached);
      })(),
    );
    return;
  }

  if (isStaticShellRequest(req, url)) {
    event.respondWith(
      caches.open(SHELL).then(async (cache) => (await cache.match(req)) ?? fetch(req)),
    );
    return;
  }

  if (req.destination === 'image') {
    event.respondWith(
      caches.open(IMAGES).then(async (cache) => {
        const shellHit = await (await caches.open(SHELL)).match(req);
        if (shellHit) return shellHit;
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        // Opaque cross-origin responses are padded to megabytes of quota each, so they are not kept.
        if (res.ok) {
          event.waitUntil(
            cache
              .put(req, res.clone())
              .then(() => cache.keys())
              .then((keys) => Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_IMAGES)).map((k) => cache.delete(k))))
              .catch(() => {}),
          );
        }
        return res;
      }),
    );
  }
});
