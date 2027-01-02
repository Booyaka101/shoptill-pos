import { signal } from '@preact/signals';
import { api, ApiError, config, setToken, setUnauthorizedHandler, NetworkError, type Bootstrap, type Order, type Product, type StockDeltaResponse, type StockEntry, type User } from './api';
import { setScaleRules } from './barcode';
import { emptyCart, type Cart } from './cart';
import { normalizeBootstrap } from './bootstrap';
import { db, delKv, delKvIf, forgetUser, getKv, setKv, type QueuedOrder } from './db';
import { setMessages } from './i18n';
import { setCurrency } from './money';
import { recent } from './recent';
import { activeShift, boot, cart, lastSync, notify, online, products, productStock, queue, register, stockById, stockHolder, stockSeq, stockUse, syncing, theme, toPack, type SaleLine } from './state';
import { restoreRequestIds } from './ui';

export const signedIn = signal<boolean | null>(null);
/** Server order numbers for sales that synced this session, so an open receipt can show its number. */
export const synced = signal<Record<string, { id: number; number: string }>>({});
/** The server runs a newer build of the till than this page. */
export const updateReady = signal(false);
/** Whether persistent origin storage has been granted by the browser (false on Safari tabs). */
export const storagePersisted = signal<boolean | null>(null);

export const MAX_ATTEMPTS = 10;

let clockSkew = 0;
/** The shop's clock, so a tablet set a few minutes out doesn't make its sales look late, or early. */
export const shopNow = () => Math.floor(Date.now() / 1000) + clockSkew;

const FLUSH_EVERY = 15_000;
const BACKOFF_BASE_MS = 15_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const STOCK_EVERY = 60_000;
const CATALOGUE_EVERY = 5 * 60_000;

function markOnline(ok: boolean) {
  if (online.value !== ok) online.value = ok;
}

/** Runs an API call, tracking connectivity from the outcome rather than trusting navigator.onLine. */
async function track<T>(p: Promise<T>): Promise<T> {
  try {
    const result = await p;
    markOnline(true);
    return result;
  } catch (e) {
    if (e instanceof NetworkError || (e instanceof ApiError && e.status >= 500)) markOnline(false);
    else if (!(e instanceof ApiError && e.status === 401)) markOnline(true);
    throw e;
  }
}

async function checkStoragePersistence() {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage) {
      storagePersisted.value = false;
      return;
    }
    const already = await navigator.storage.persisted?.();
    if (already) {
      storagePersisted.value = true;
      return;
    }
    storagePersisted.value = (await navigator.storage.persist?.()) ?? false;
  } catch {
    storagePersisted.value = false;
  }
}

function applyBootstrap(raw: Bootstrap) {
  const b = normalizeBootstrap(raw);
  boot.value = b;
  updateReady.value = !!b.version && config.version !== 'dev' && b.version !== config.version;
  setCurrency(b.currency);
  if (b.i18n) setMessages(b.i18n);
  if (b.scale_rules) setScaleRules(b.scale_rules);
  if (b.active_shift !== undefined) activeShift.value = b.active_shift ?? null;
  const current = register.value && b.registers.find((r) => r.id === register.value!.id);
  if (register.value && !current) register.value = null;
  else if (current) register.value = current;
}

export async function restore() {
  setUnauthorizedHandler(() => void signOut(false));
  const [token, b, reg, savedCart, savedTheme, since, skew] = await Promise.all([
    getKv<string>('token'),
    getKv<Bootstrap>('bootstrap'),
    getKv<Bootstrap['registers'][number]>('register'),
    getKv<Cart>('cart'),
    getKv<typeof theme.value>('theme'),
    getKv<number>('lastSync'),
    getKv<number>('clockSkew'),
  ]);
  let storedTheme: string | null = null;
  try {
    storedTheme = localStorage.getItem('booyaka:theme');
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  if (storedTheme === 'light' || storedTheme === 'dark') theme.value = storedTheme;
  else if (savedTheme) theme.value = savedTheme;
  clockSkew = skew ?? 0;
  await restoreRequestIds().catch(() => {});
  // Kept when signed out too, or the first save would wipe the open sale.
  if (savedCart) cart.value = savedCart;
  if (!token || !b) {
    await loadQueue();
    void checkStoragePersistence();
    signedIn.value = false;
    return;
  }
  setToken((ours = token));
  register.value = reg ?? null;
  applyBootstrap(b);
  await loadQueue();
  lastSync.value = since ?? null;
  await loadProducts();
  void checkStoragePersistence();
  signedIn.value = true;
}

async function loadProducts() {
  const all = await (await db()).getAll('products');
  products.value = new Map(all.map((p) => [p.id, p]));
}

// Bumped when the user changes, so a sync started for the last one stops before it writes anything.
let session = 0;
let running: Promise<void> | null = null;
let runningFull = false;
// The token this tab signed in with. Another tab may have signed someone else in since.
let ours: string | null = null;

export async function signIn(username: string, password: string) {
  session++;
  newestWebOrder = null;
  const device = `${navigator.platform || 'Device'} till`.trim();
  const { token } = await track(api.login(username, password, device));
  setToken((ours = token));
  const b = await track(api.bootstrap());
  while (running) await running.catch(() => {});
  // A different user on this device starts from a clean cache; unsynced and parked sales stay.
  const previous = await getKv<Bootstrap>('bootstrap');
  if (previous && previous.user?.id !== b.user.id) {
    await forgetUser();
    products.value = new Map();
    lastSync.value = null;
    cart.value = emptyCart();
    recent.value = [];
  }
  await setKv('token', token);
  await setKv('bootstrap', b);
  void checkStoragePersistence();
  applyBootstrap(b);
  await loadQueue();
  if (!register.value && b.registers.length === 1) chooseRegister(b.registers[0]);
  signedIn.value = true;
  channel?.postMessage('signIn');
  // Signed in either way, so a catalogue that fails to download doesn't leave the cashier at the sign-in screen.
  void syncCatalogue(true).catch((e) => notify(`The products could not be downloaded: ${e instanceof Error ? e.message : e}. The till will try again.`, 'error'));
  void flushQueue(true);
  void pollToPack().catch(() => {});
}

export async function pinSwitch(pin: string): Promise<User> {
  session++;
  newestWebOrder = null;
  const res = await track(api.pinSwitch(pin, register.value?.id));
  setToken((ours = res.token));
  await setKv('token', res.token);
  const cur = boot.value;
  if (cur) {
    const nextBoot: Bootstrap = {
      ...cur,
      user: res.user,
      may_change_prices: res.user.can_edit ?? cur.may_change_prices,
    };
    await setKv('bootstrap', nextBoot);
    applyBootstrap(nextBoot);
  }
  cart.value = emptyCart();
  await loadQueue();
  signedIn.value = true;
  channel?.postMessage('pinSwitch');
  void track(api.bootstrap())
    .then(async (fresh) => {
      await setKv('bootstrap', fresh);
      applyBootstrap(fresh);
    })
    .catch(() => {});
  void flushQueue(true);
  return res.user;
}

export function chooseRegister(r: Bootstrap['registers'][number]) {
  register.value = r;
  void setKv('register', r);
}

export async function signOut(callServer = true) {
  session++;
  const previous = ours;
  // Capture the old credentials before clearing them, but don't keep the till signed in while logout waits.
  const logout = callServer ? api.logout().catch(() => {}) : Promise.resolve();
  setToken(null);
  ours = null;
  signedIn.value = false;
  toPack.value = { web: 0, later: 0 };
  await Promise.all([logout, previous ? delKvIf('token', previous) : Promise.resolve()]);
  channel?.postMessage('signOut');
}

export function currentUser(): User | null {
  return boot.value?.user ?? null;
}

/**
 * Full sync on first run or when asked, otherwise only products changed since the last sync plus a
 * prune of anything deleted or unpublished.
 */
export function syncCatalogue(full = false): Promise<void> {
  // A full sync asked for during a quick one runs after it, rather than being answered by it.
  if (running && full && !runningFull) return running.catch(() => {}).then(() => syncCatalogue(true));
  if (!running) {
    runningFull = full;
    running = download(full).finally(() => (running = null));
  }
  return running;
}

async function download(full: boolean) {
  const mine = session;
  const stock = stockTaken;
  const current = () => {
    if (session !== mine) throw new Error('The user changed during the product sync.');
  };
  syncing.value = true;
  try {
    editedDuringSync.clear();
    const b = await track(api.bootstrap());
    current();
    // A new plugin version can add product fields the cached catalogue doesn't have. Forgetting the
    // last sync, rather than passing full, keeps it a full download until one gets through.
    if (boot.value && boot.value.version !== b.version) {
      lastSync.value = null;
      await delKv('lastSync');
      current();
    }
    clockSkew = b.server_time - Math.floor(Date.now() / 1000);
    await setKv('clockSkew', clockSkew);
    current();
    await setKv('bootstrap', b);
    current();
    applyBootstrap(b);

    const savedCursor = await getKv<{ after: number; since?: number }>('syncCursor');
    const resumeFull = !full && !lastSync.value && savedCursor && savedCursor.since === undefined;
    const isFull = full || resumeFull;
    const since = isFull || !lastSync.value ? undefined : lastSync.value - 120;
    let startAfter = resumeFull && savedCursor ? savedCursor.after : 0;
    const d = await db();
    const fetchedMap = new Map<number, Product>();
    let cleared = false;
    let usedCursor = false;

    for (let after: number | null = startAfter; after !== null; ) {
      current();
      const res: { products: Product[]; next_after: number | null } = await track(api.products(after, since, 500));
      current();
      const pageItems = res.products.map((p) => editedDuringSync.get(p.id) ?? p);
      if (pageItems.length || (isFull && !resumeFull && !cleared)) {
        const tx = d.transaction('products', 'readwrite');
        if (isFull && !resumeFull && !cleared) {
          await tx.store.clear();
          cleared = true;
        }
        await Promise.all(pageItems.map((p) => tx.store.put(p)));
        await tx.done;
      }
      for (const p of pageItems) fetchedMap.set(p.id, p);
      if (res.next_after !== null && res.next_after <= after) throw new Error('The shop sent the same page of products twice.');
      after = res.next_after;
      if (after !== null) {
        usedCursor = true;
        await setKv('syncCursor', { after, since });
      }
    }
    if (usedCursor || savedCursor) await delKv('syncCursor');
    current();

    const next = isFull && !resumeFull ? new Map<number, Product>() : new Map(products.value);
    for (const [id, p] of fetchedMap) next.set(id, p);

    if (!isFull) {
      if (Object.keys(api).includes('tombstones')) {
        const tSeq = (await getKv<number>('tombstoneSeq')) ?? 0;
        const tomb = await track(api.tombstones(tSeq));
        current();
        const toDelete = tomb.ids.filter((id) => next.has(id));
        if (toDelete.length) {
          for (const id of toDelete) next.delete(id);
          const tx = d.transaction('products', 'readwrite');
          await Promise.all(toDelete.map((id) => tx.store.delete(id)));
          await tx.done;
        }
        await setKv('tombstoneSeq', tomb.seq);
      } else if (Object.keys(api).includes('productIds')) {
        const live = new Set(await track(api.productIds()));
        current();
        const removed: number[] = [];
        for (const id of next.keys()) {
          if (!live.has(id)) {
            next.delete(id);
            removed.push(id);
          }
        }
        if (removed.length) {
          const tx = d.transaction('products', 'readwrite');
          await Promise.all(removed.map((id) => tx.store.delete(id)));
          await tx.done;
        }
      }
    } else if (stockById.value.size) {
      stockById.value = new Map();
    }

    // And any saved while those writes ran.
    for (const [id, p] of editedDuringSync) if (next.has(id)) next.set(id, p);
    products.value = next;
    lastSync.value = b.server_time;
    await setKv('lastSync', b.server_time);
    // A sale that synced meanwhile may be missing from the stock downloaded, and was taken off what this replaced.
    if (stockTaken !== stock) await pollStock().catch(() => {});
  } finally {
    syncing.value = false;
  }
}

// Null until the first look, so the orders already waiting at sign-in aren't announced.
let newestWebOrder: number | null = null;
let packPolls = 0;
let packInFlight: Promise<void> | null = null;

/** Keeps the count of web orders to pack, and says when a new one comes in. */
export async function pollToPack() {
  if (packInFlight) return packInFlight;
  packInFlight = (async () => {
    const mine = session;
    const poll = ++packPolls;
    if (Object.keys(api).includes('packCounts')) {
      const counts = await track(api.packCounts());
      if (session !== mine || poll !== packPolls) return;
      toPack.value = { web: counts.web, later: counts.later };
      if (boot.value?.user.can_manage_orders && counts.newest_web_id) {
        if (newestWebOrder !== null && counts.newest_web_id > newestWebOrder) {
          notify(`New web order #${counts.newest_web_number ?? counts.newest_web_id} to pack.`);
        }
        newestWebOrder = Math.max(newestWebOrder ?? 0, counts.newest_web_id);
      }
      return;
    }
    const [web, later] = await Promise.all([
      boot.value?.user.can_manage_orders ? track(api.orders('', 1, 'web', 'processing')) : null,
      track(api.orders('', 1, 'later', 'processing')),
    ]);
    if (session !== mine || poll !== packPolls) return;
    toPack.value = { web: web?.total ?? 0, later: later.total };
    if (!web) return;
    const { orders } = web;
    const newest = orders.reduce((a, o) => (o.id > a.id ? o : a), orders[0]);
    if (newest && newestWebOrder !== null && newest.id > newestWebOrder) notify(`New web order #${newest.number} to pack.`);
    newestWebOrder = Math.max(newestWebOrder ?? 0, newest?.id ?? 0);
  })().finally(() => {
    packInFlight = null;
  });
  return packInFlight;
}

// Edits saved while a sync was downloading, which may have fetched the product before the edit.
const editedDuringSync = new Map<number, Product>();

// Counts synced sales taken off the local stock, so stock read from the shop before one of them is known to be stale.
let stockTaken = 0;
let stockInFlight: Promise<void> | null = null;

/** Stock changes don't touch a product's modified date, so stock is polled on its own. */
export async function pollStock(): Promise<void> {
  if (stockInFlight) return stockInFlight;
  stockInFlight = pollStockLoop(0).finally(() => {
    stockInFlight = null;
  });
  return stockInFlight;
}

async function pollStockLoop(retry: number): Promise<void> {
  const mine = session;
  const taken = stockTaken;
  const res = await track(api.stock(stockSeq.value));
  if (session !== mine) return;
  if (stockTaken !== taken && retry < 2) return pollStockLoop(retry + 1);
  if (Array.isArray(res)) {
    await applyStockRows(res);
  } else {
    applyStockDelta(res);
  }
}

export function applyStockDelta(delta: StockDeltaResponse) {
  const next = delta.full ? new Map<number, StockEntry>() : new Map(stockById.value);
  let changed = delta.full && stockById.value.size > 0;
  for (const [idStr, row] of Object.entries(delta.items)) {
    const id = Number(idStr);
    const p = products.value.get(id);
    const qty = p && !p.manage_stock ? null : row.stock_quantity;
    const cur = next.get(id);
    if (!cur || cur.stock_quantity !== qty || cur.stock_status !== row.stock_status) {
      next.set(id, { stock_quantity: qty, stock_status: row.stock_status });
      changed = true;
    }
  }
  if (changed) stockById.value = next;
  if (typeof delta.seq === 'number') stockSeq.value = delta.seq;
}

async function applyStockRows(rows: { id: number; stock_quantity: number | null; stock_status: string }[]) {
  const next = new Map(stockById.value);
  let changed = false;
  for (const row of rows) {
    const p = products.value.get(row.id);
    if (!p) continue;
    const qty = p.manage_stock ? row.stock_quantity : null;
    const cur = productStock(p);
    if (cur.stock_quantity !== qty || cur.stock_status !== row.stock_status) {
      next.set(row.id, { stock_quantity: qty, stock_status: row.stock_status });
      changed = true;
    }
  }
  if (changed) stockById.value = next;
}

/** A product edited at the till: straight into the catalogue, and into cart lines still at its old price. */
export async function saveEdited(p: Product) {
  if (syncing.value) editedDuringSync.set(p.id, p);
  const old = products.value.get(p.id);
  products.value = new Map(products.value).set(p.id, p);
  await (await db()).put('products', p);
  await applyStockRows([{ id: p.id, stock_quantity: p.stock_quantity, stock_status: p.stock_status }]);
  if (old && p.price !== null && old.price !== p.price) {
    cart.value = {
      ...cart.value,
      lines: cart.value.lines.map((l) => (l.productId === p.id && l.price === l.listPrice ? { ...l, price: p.price!, listPrice: p.price, cost: p.cost ?? undefined } : l)),
    };
  }
  channel?.postMessage({
    products: true,
    stock: [{ id: p.id, stock_quantity: p.stock_quantity, stock_status: p.stock_status }],
  });
  // Variations sharing the stock changed with it.
  if (p.stock_id && p.stock_id !== p.id) await pollStock().catch(() => {});
}

/** Other tabs of the till share the queue in IndexedDB; this tells them when it changes. */
let channel: BroadcastChannel | null = null;

function belongsToCurrentUser(q: QueuedOrder): boolean {
  const uid = boot.value?.user?.id;
  if (!uid) return true;
  if (q.user_id !== undefined) return q.user_id === uid;
  const payloadCashier = typeof q.payload?.cashier_id === 'number' ? q.payload.cashier_id : undefined;
  return payloadCashier === undefined || payloadCashier === uid;
}

export async function loadQueue() {
  const all = await (await db()).getAll('queue');
  queue.value = all.filter(belongsToCurrentUser).sort((a, b) => a.created_at - b.created_at);
  return queue.value;
}

async function queueChanged() {
  await loadQueue();
  channel?.postMessage('queue');
}

/** A sale another tab sent took stock this tab can't see, and its receipt may be open here. */
async function otherTabChanged(data: unknown) {
  if (data === 'signOut') {
    const token = await getKv<string>('token').catch(() => undefined);
    if (!token || token !== ours) {
      session++;
      setToken(null);
      ours = null;
      signedIn.value = false;
      toPack.value = { web: 0, later: 0 };
    }
    return;
  }
  if (data === 'signIn' || data === 'pinSwitch') {
    const [token, b] = await Promise.all([getKv<string>('token'), getKv<Bootstrap>('bootstrap')]);
    if (token && b && (token !== ours || b.user.id !== boot.value?.user.id)) {
      session++;
      setToken((ours = token));
      applyBootstrap(b);
      if (data === 'signIn') await loadProducts();
      await loadQueue();
      signedIn.value = true;
    }
    return;
  }
  const msg = (data && typeof data === 'object' ? data : null) as {
    synced?: typeof synced.value;
    products?: boolean;
    stock?: { id: number; stock_quantity: number | null; stock_status: string }[];
  } | null;
  const sent = msg?.synced;
  const productsChanged = data === 'products' || !!msg?.products;
  const stockRows = Array.isArray(msg?.stock) ? msg.stock : null;
  if (sent) {
    synced.value = capSynced({ ...synced.value, ...sent });
    stockTaken++;
  }
  if (sent || productsChanged) await loadProducts();
  if (stockRows?.length) await applyStockRows(stockRows);
  await loadQueue();
}

/**
 * Changes one queued sale, or removes it when `change` returns null, and returns it as it was. The
 * transaction starts before the first await, so callers can check other state just before calling.
 */
async function updateQueued(d: Awaited<ReturnType<typeof db>>, clientId: string, change: (q: QueuedOrder) => QueuedOrder | null) {
  const tx = d.transaction('queue', 'readwrite');
  const item = await tx.store.get(clientId);
  const next = item && change(item);
  if (next) await tx.store.put(next);
  else if (item) await tx.store.delete(clientId);
  await tx.done;
  return item;
}

export async function enqueue(order: QueuedOrder, opts?: { clearCart?: boolean; replaceClientId?: string }) {
  const uid = boot.value?.user?.id;
  const tagged: QueuedOrder = order.user_id === undefined && uid ? { ...order, user_id: uid } : order;
  const dbMod = await import('./db');
  if (opts?.clearCart !== false && Object.keys(dbMod).includes('enqueueAndClearCart')) {
    await dbMod.enqueueAndClearCart(tagged, emptyCart(), opts?.replaceClientId);
  } else {
    await (await db()).put('queue', tagged);
  }
  // The sale is saved now; a failure past here must not tell the cashier it wasn't.
  await queueChanged().catch(() => {});
  void flushQueue(true);
}

const SECRET_KEY_RE = /^(?:token|password|secret|auth|authorization|api_?key)$/i;

function stripSecrets(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(stripSecrets);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === 'cost' || SECRET_KEY_RE.test(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return val;
}

/** Exports the current user's unsynced queue as JSON for emergency backup, stripping cost and credentials. */
export async function exportQueueJson(): Promise<string> {
  const all = await (await db()).getAll('queue').catch(() => queue.value);
  const scoped = all.filter(belongsToCurrentUser).sort((a, b) => a.created_at - b.created_at);
  return JSON.stringify(
    {
      exported_at: new Date().toISOString(),
      orders: scoped.map((q) => stripSecrets(q)),
    },
    null,
    2,
  );
}

let flushing: Promise<void> | null = null;
let again = false;
let flushFailures = 0;
let flushBackoffUntil = 0;

export function flushQueue(force = false) {
  if (force) flushBackoffUntil = 0;
  // A sale queued or retried mid-flush missed that pass, so it gets another rather than waiting for the timer.
  if (flushing) {
    again = true;
    return flushing;
  }
  if (!force && Date.now() < flushBackoffUntil) return Promise.resolve();
  flushing = (async () => {
    try {
      do {
        again = false;
        // One flush at a time across tabs too, so two tabs never send the same sale at once. A failed pass
        // leaves the queue for the next one.
        await (navigator.locks ? navigator.locks.request('shoptill-flush', doFlush) : doFlush()).catch(() => {});
      } while (again && Date.now() >= flushBackoffUntil);
    } finally {
      flushing = null;
    }
  })();
  return flushing;
}

/** Takes a synced sale off the local stock, which would otherwise look free again until the next poll. */
async function takeStock(lines: SaleLine[]) {
  stockTaken++;
  const used = stockUse(lines);
  const rows: { id: number; stock_quantity: number | null; stock_status: string }[] = [];
  for (const p of products.value.values()) {
    const cur = productStock(p);
    if (!p.manage_stock || cur.stock_quantity === null) continue;
    const dec = used.get(stockHolder(p.id));
    if (dec) rows.push({ id: p.id, stock_quantity: cur.stock_quantity - dec, stock_status: cur.stock_status });
  }
  await applyStockRows(rows);
  if (rows.length) {
    const tx = (await db()).transaction('products', 'readwrite');
    await Promise.all(
      rows.map(async (r) => {
        const cached = await tx.store.get(r.id);
        if (cached) await tx.store.put({ ...cached, stock_quantity: r.stock_quantity, stock_status: r.stock_status });
      }),
    );
    await tx.done;
  }
  return rows;
}

function capSynced(next: Record<string, { id: number; number: string }>): Record<string, { id: number; number: string }> {
  const entries = Object.entries(next);
  return entries.length <= 100 ? next : Object.fromEntries(entries.slice(-100));
}

async function doFlush() {
  const d = await db();
  // Another tab may have sent some of these already.
  await loadQueue();
  const taken = stockTaken;
  let waits = false;
  let unauthorized = false;
  let transientFailure = false;
  let any5xx = false;
  let succeeded = 0;
  for (const item of queue.value.filter((q) => q.status === 'pending')) {
    try {
      const payload = item.attempts > 0 || !online.value ? { ...item.payload, offline: true } : item.payload;
      const order: Order | null = await track(api.createOrder(payload));
      if (!order?.id) throw new ApiError('The shop sent back an empty reply.', 502, 'empty_reply');
      succeeded++;
      flushFailures = 0;
      flushBackoffUntil = 0;
      synced.value = capSynced({ ...synced.value, [item.client_id]: { id: order.id, number: order.number } });
      const sent = await updateQueued(d, item.client_id, () => null);
      // Off the queue and onto the stock in the same tick, so the sale is never counted twice or not at all.
      queue.value = queue.value.filter((q) => q.client_id !== item.client_id);
      const stockRows = await takeStock((item.payload.lines ?? []) as SaleLine[]);
      waits ||= !!item.payload.fulfil;
      channel?.postMessage({ synced: { [item.client_id]: synced.value[item.client_id] }, stock: stockRows });
      const to = sent?.email_to;
      if (to) {
        api.email(order.id, to).then(
          () => notify(`Receipt for order #${order.number} emailed to ${to}.`),
          (e) => notify(`The receipt for order #${order.number} could not be emailed: ${e instanceof Error ? e.message : e}. Send it again from Orders.`, 'error'),
        );
      }
    } catch (e) {
      // Deterministic 400/422 validation errors and ShopTill's own refusals are final; 401/403/409/429/5xx may clear up.
      const refused =
        e instanceof ApiError &&
        e.code !== 'shoptill_in_progress' &&
        (e.status === 400 ||
          e.status === 422 ||
          (e.status >= 400 && e.status < 500 && ![401, 429].includes(e.status) && e.code.startsWith('shoptill_')));
      const error = e instanceof Error ? e.message : String(e);
      let hitDeadLetter = false;
      await updateQueued(d, item.client_id, (q) => {
        const attempts = q.attempts + 1;
        const deadLetter = !refused && attempts >= MAX_ATTEMPTS;
        hitDeadLetter = deadLetter;
        return {
          ...q,
          status: refused || deadLetter ? 'failed' : 'pending',
          dead_letter: deadLetter || q.dead_letter,
          error: deadLetter ? `${error} (stopped after ${MAX_ATTEMPTS} attempts)` : error,
          attempts,
        };
      });
      if (refused || hitDeadLetter) notify(`A sale could not be saved: ${error}`, 'error');
      if (e instanceof ApiError && e.status === 401) {
        unauthorized = true;
        break;
      }
      // Network outages and 429 rate limits stop the pass; 5xx on one order advances so healthy orders behind it still sync.
      if (!(e instanceof ApiError) || e.status === 429) {
        transientFailure = true;
        break;
      }
      if (e.status >= 500) {
        any5xx = true;
      }
    }
  }
  if (transientFailure || (any5xx && succeeded === 0)) {
    flushFailures++;
    flushBackoffUntil = Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (flushFailures - 1));
  }
  await queueChanged();
  if (!unauthorized && signedIn.value) {
    // A sale saved on an earlier try whose reply was lost may already be in the stock this took it off.
    if (stockTaken !== taken) await pollStock().catch(() => {});
    if (waits) await pollToPack().catch(() => {});
  }
}

export async function retryQueued(clientId: string) {
  if (!(await updateQueued(await db(), clientId, (q) => ({ ...q, status: 'pending', error: undefined })))) return;
  flushFailures = 0;
  await queueChanged();
  await flushQueue(true);
}

export async function discardQueued(clientId: string) {
  await (await db()).delete('queue', clientId);
  await queueChanged();
}

/** Emails a sale's receipt now if the sale has reached the shop, otherwise once it does. True when sent now. */
export async function emailReceipt(clientId: string, email: string) {
  const d = await db();
  // No await between this check and the update: a flush either sees the address or has already marked the sale synced.
  const saved = synced.value[clientId];
  if (saved) {
    await api.email(saved.id, email);
    return true;
  }
  if (!(await updateQueued(d, clientId, (q) => ({ ...q, email_to: email })))) throw new Error('This sale is already saved to the shop. Email it from Orders.');
  await queueChanged();
  return false;
}

let started = false;

export function startBackgroundSync() {
  if (started) return;
  started = true;
  const quietly = (fn: () => Promise<unknown>) => () => void fn().catch(() => {});
  // With nothing to send a flush makes no request, and the till would read offline until the next poll.
  window.addEventListener('online', () => {
    flushFailures = 0;
    quietly(() => flushQueue(true).then(pollStock))();
  });
  window.addEventListener('offline', () => markOnline(false));
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('shoptill');
    channel.onmessage = (e) => quietly(() => otherTabChanged(e.data))();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') quietly(flushQueue)();
  });
  setInterval(() => {
    if (signedIn.value && queue.value.some((q) => q.status === 'pending')) quietly(flushQueue)();
  }, FLUSH_EVERY);
  setInterval(() => signedIn.value && (quietly(pollStock)(), quietly(pollToPack)()), STOCK_EVERY);
  // Stock taken while the catalogue downloads would otherwise be overwritten until the next poll.
  setInterval(() => signedIn.value && quietly(() => syncCatalogue().then(pollStock))(), CATALOGUE_EVERY);
  if (signedIn.value) {
    quietly(flushQueue)();
    quietly(() => syncCatalogue().then(pollStock))();
    quietly(pollToPack)();
  }
}
