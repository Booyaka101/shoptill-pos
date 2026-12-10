import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const swSource = readFileSync(resolve(import.meta.dirname, '../../public/sw.js'), 'utf8');

function makeCacheStorage() {
  const stores = new Map<string, Map<string, Response>>();
  const open = async (name: string) => {
    let map = stores.get(name);
    if (!map) stores.set(name, (map = new Map()));
    return {
      match: async (req: string | { url: string }) => {
        const key = typeof req === 'string' ? req : req.url;
        return map!.get(key)?.clone();
      },
      put: async (req: string | { url: string }, res: Response) => {
        const key = typeof req === 'string' ? req : req.url;
        map!.set(key, res.clone());
      },
      add: async (url: string) => {
        const res = await currentFetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        map!.set(url, res.clone());
      },
      delete: async (req: string | { url: string }) => map!.delete(typeof req === 'string' ? req : req.url),
      keys: async () => [...map!.keys()].map((url) => ({ url })),
    };
  };
  let currentFetch: (input: string) => Promise<Response> = async () => new Response('', { status: 404 });
  return {
    stores,
    caches: {
      open,
      match: async (req: string | { url: string }) => {
        for (const name of stores.keys()) {
          const hit = await (await open(name)).match(req);
          if (hit) return hit;
        }
        return undefined;
      },
    },
    setFetch(fn: (input: string) => Promise<Response>) {
      currentFetch = fn;
    },
  };
}

function bootSw(scope: string, fetchImpl: (req: string | { url: string }) => Promise<Response>) {
  const listeners = new Map<string, (event: unknown) => void>();
  const storage = makeCacheStorage();
  storage.setFetch((u) => fetchImpl(u));
  const selfObj = {
    registration: { scope },
    skipWaiting: vi.fn().mockResolvedValue(undefined),
    clients: { claim: vi.fn().mockResolvedValue(undefined) },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
  };
  const context = vm.createContext({
    self: selfObj,
    caches: storage.caches,
    fetch: (req: string | { url: string }, init?: unknown) => (fetchImpl as (r: unknown, i?: unknown) => Promise<Response>)(req, init),
    URL,
    Response,
    Promise,
    Set,
    Array,
    JSON,
    Math,
    Error,
    setTimeout,
  });
  vm.runInContext(swSource, context);

  const runInstall = async () => {
    const waits: Promise<unknown>[] = [];
    listeners.get('install')?.({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  const runFetch = async (url: string, opts: { mode?: string; destination?: string; method?: string } = {}): Promise<Response | null> => {
    let responded: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    listeners.get('fetch')?.({
      request: { url, method: opts.method ?? 'GET', mode: opts.mode ?? 'cors', destination: opts.destination ?? '' },
      respondWith: (p: Promise<Response>) => (responded = p),
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    });
    const res = responded ? await (responded as Promise<Response>) : null;
    await Promise.all(waits);
    return res;
  };
  return { storage, selfObj, runInstall, runFetch };
}

describe('service worker', () => {
  it('pre-caches renamed plugin assets, icon.svg, manifest.webmanifest, and preserves one previous build of chunks', async () => {
    const scope = 'https://shop.example/pos/';
    let version = 1;
    const htmlV1 = `<html><head><link rel="manifest" href="https://shop.example/pos/manifest.webmanifest"><link rel="icon" href="https://shop.example/wp-content/plugins/shoptill-pro/app/icon.svg"><link rel="apple-touch-icon" href="https://shop.example/wp-content/plugins/shoptill-pro/app/icon-192.png"><script type="module" src="https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v1.js"></script><script>window.SHOPTILL={};</script></head></html>`;
    const htmlV2 = `<html><head><link rel="manifest" href="https://shop.example/pos/manifest.webmanifest"><link rel="icon" href="https://shop.example/wp-content/plugins/shoptill-pro/app/icon.svg"><script type="module" src="https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v2.js"></script><script>window.SHOPTILL={};</script></head></html>`;
    const htmlV3 = `<html><head><link rel="manifest" href="https://shop.example/pos/manifest.webmanifest"><link rel="icon" href="https://shop.example/wp-content/plugins/shoptill-pro/app/icon.svg"><script type="module" src="https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v3.js"></script><script>window.SHOPTILL={};</script></head></html>`;

    const fetchMock = vi.fn(async (req: string | { url: string }) => {
      const url = typeof req === 'string' ? req : req.url;
      if (url === scope) return new Response(version === 1 ? htmlV1 : version === 2 ? htmlV2 : htmlV3, { status: 200 });
      return new Response(`body:${url}`, { status: 200 });
    });

    const sw = bootSw(scope, fetchMock);
    await sw.runInstall();

    const shell = sw.storage.stores.get('shoptill-shell')!;
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v1.js')).toBe(true);
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/icon.svg')).toBe(true);
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/icon-192.png')).toBe(true);
    expect(shell.has('https://shop.example/pos/manifest.webmanifest')).toBe(true);

    // Offline asset fetch from renamed plugin directory hits SHELL without hitting network.
    fetchMock.mockClear();
    const assetRes = await sw.runFetch('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v1.js', { destination: 'script' });
    expect(await assetRes?.text()).toContain('index-v1.js');
    expect(fetchMock).not.toHaveBeenCalled();

    // Update to v2 preserves v1 chunk for already-open tabs.
    version = 2;
    await sw.runInstall();
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v2.js')).toBe(true);
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v1.js')).toBe(true);

    // Update to v3 keeps v2 and evicts v1 (2 builds old).
    version = 3;
    await sw.runInstall();
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v3.js')).toBe(true);
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v2.js')).toBe(true);
    expect(shell.has('https://shop.example/wp-content/plugins/shoptill-pro/app/assets/index-v1.js')).toBe(false);
  });

  it('handles /pos without trailing slash and avoids hijacking storefront under plain permalinks', async () => {
    const html = `<html><head><script src="https://shop.example/wp-content/plugins/pos/app/assets/app.js"></script><script>window.SHOPTILL={};</script></head></html>`;

    const prettySw = bootSw('https://shop.example/pos/', async () => new Response(html, { status: 200 }));
    await prettySw.runInstall();
    const noSlash = await prettySw.runFetch('https://shop.example/pos', { mode: 'navigate' });
    expect(await noSlash?.text()).toContain('window.SHOPTILL=');

    const plainSw = bootSw('https://shop.example/?shoptill_app=index', async () => new Response(html, { status: 200 }));
    await plainSw.runInstall();
    // WooCommerce storefront '/' must pass through untouched (returns null from runFetch when respondWith wasn't called).
    expect(await plainSw.runFetch('https://shop.example/', { mode: 'navigate' })).toBeNull();
    const plainTill = await plainSw.runFetch('https://shop.example/?shoptill_app=index', { mode: 'navigate' });
    expect(await plainTill?.text()).toContain('window.SHOPTILL=');
  });

  it('enforces same-origin on static shell requests, ignores opaqueredirect, and uses no-store for shell assets', async () => {
    const scope = 'https://shop.example/pos/';
    const html = `<html><head><script type="module" src="https://shop.example/wp-content/plugins/shoptill/app/assets/index-new.js"></script><script id="shoptill-config" type="application/json">{}</script></head></html>`;
    const fetchCalls: { url: string; cache?: string }[] = [];
    let navMode: 'ok' | 'redirect' = 'ok';

    const fetchMock = vi.fn(async (req: string | { url: string; cache?: string }, init?: { cache?: string }) => {
      const url = typeof req === 'string' ? req : req.url;
      fetchCalls.push({ url, cache: init?.cache ?? (typeof req === 'object' ? req.cache : undefined) });
      if (url === scope && navMode === 'redirect') {
        return { ok: false, status: 302, type: 'opaqueredirect', clone: () => ({ text: async () => '' }) } as unknown as Response;
      }
      if (url === scope) return new Response(html, { status: 200 });
      return new Response(`body:${url}`, { status: 200 });
    });

    const sw = bootSw(scope, fetchMock as (req: string | { url: string }) => Promise<Response>);
    await sw.runInstall();
    // Bundles are fetched with cache: 'no-store'.
    expect(fetchCalls.some((c) => c.url.includes('index-new.js') && c.cache === 'no-store')).toBe(true);

    // Cross-origin static script/style/asset requests are NOT intercepted by SHELL.
    expect(await sw.runFetch('https://cdn.other.example/wp-content/plugins/shoptill/app/assets/evil.js', { destination: 'script' })).toBeNull();

    // Opaque redirect during navigation falls back to cached shell instead of returning the redirect.
    navMode = 'redirect';
    const navRes = await sw.runFetch('https://shop.example/pos/', { mode: 'navigate' });
    expect(navRes?.ok).toBe(true);
    expect(await navRes?.text()).toContain('shoptill-config');
  });
});
