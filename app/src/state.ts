import { computed, effect, signal } from '@preact/signals';
import type { Bootstrap, Currency, Product, Register, ShiftRecord, StockEntry } from './api';
import { decodeScan, gtinKey, upceToUpca, type ScaleBarcodeRule } from './barcode';
import { emptyCart, totals, type Cart } from './cart';
import type { QueuedOrder, Receipt } from './db';
import { flushPendingReload, setKv, setReloadGuard } from './db';
import { normalizeSearch } from './i18n';

export type Screen = 'sell' | 'orders' | 'reports' | 'settings';

export const boot = signal<Bootstrap | null>(null);
export const register = signal<Register | null>(null);
export const products = signal<Map<number, Product>>(new Map());
/** Decoupled live stock map so 60s stock deltas do not clone the 50k product catalog Map. */
export const stockById = signal<Map<number, StockEntry>>(new Map());
export const stockSeq = signal<number>(0);
export const activeShift = signal<ShiftRecord | null>(null);
export const cart = signal<Cart>(emptyCart());
/** Set while this tab takes payment, when the sale must not change under it. */
export const checkingOut = signal(false);
/** A sale another tab sent while this one was taking payment, applied once it stops. */
export const heldCart = signal<Cart | null>(null);
export const queue = signal<QueuedOrder[]>([]);
export const online = signal(navigator.onLine);
export const syncing = signal(false);
export const lastSync = signal<number | null>(null);
const THEME_STORAGE_KEY = 'booyaka:theme';

export function readStoredTheme(): 'light' | 'dark' | null {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return null;
}

export const screen = signal<Screen>('sell');
export const theme = signal<'light' | 'dark' | 'system'>(readStoredTheme() ?? 'system');
export const toast = signal<{ text: string; kind: 'info' | 'error'; undo?: () => void } | null>(null);
/** Orders waiting to be packed: web orders for staff who move them along, and till sales handed over later. */
export const toPack = signal({ web: 0, later: 0 });
/** Set by the Orders badge, so the list opens on the orders waiting to be packed. */
export const openToPack = signal<'web' | 'later' | null>(null);

export const cartTotals = computed(() => (boot.value ? totals(cart.value, boot.value.tax) : null));
export const pendingCount = computed(() => queue.value.filter((q) => q.status === 'pending').length);
export const failedCount = computed(() => queue.value.filter((q) => q.status === 'failed').length);

export type SaleLine = { product_id?: number; qty: number };

export const stockHolder = (id: number) => products.value.get(id)?.stock_id ?? id;

/** Reads live stock from decoupled `stockById`, falling back to the product snapshot. */
export function productStock(p: Product): StockEntry {
  return stockById.value.get(p.id) ?? { stock_quantity: p.stock_quantity, stock_status: p.stock_status };
}

/** O(1) GTIN index across sellable simple products and variations. */
export const byGtin = computed(() => {
  const map = new Map<string, number>();
  for (const p of products.value.values()) {
    if (p.type === 'variable' || !p.gtin) continue;
    const raw = gtinKey(p.gtin);
    if (raw && !map.has(raw)) map.set(raw, p.id);
    const expanded = gtinKey(upceToUpca(p.gtin));
    if (expanded && !map.has(expanded)) map.set(expanded, p.id);
  }
  return map;
});

/** O(1) SKU index (lowercased) across sellable simple products and variations. */
export const bySku = computed(() => {
  const map = new Map<string, number>();
  for (const p of products.value.values()) {
    if (p.type === 'variable' || !p.sku) continue;
    const key = p.sku.trim().toLowerCase();
    if (key && !map.has(key)) map.set(key, p.id);
  }
  return map;
});

/** Pre-normalized search strings per product ID so grid filtering avoids per-keystroke normalization. */
export const normSearch = computed(() => {
  const locale = boot.value?.bcp47 || 'en-US';
  const map = new Map<number, string>();
  for (const p of products.value.values()) {
    map.set(p.id, normalizeSearch(`${p.name}\0${p.sku}\0${p.gtin}`, locale));
  }
  return map;
});

/** O(1) product lookup by barcode/SKU using `byGtin` and `bySku` indices. */
export function lookupByCode(
  code: string,
  opts?: { rules?: ScaleBarcodeRule[]; decimals?: number; verifyCheckDigit?: boolean },
): Product | undefined {
  const trimmed = code.trim();
  if (!trimmed) return undefined;
  const rawHit = byGtin.value.get(gtinKey(upceToUpca(trimmed)));
  if (rawHit !== undefined) return products.value.get(rawHit);
  const decoded = decodeScan(trimmed, opts);
  const gtinHit = byGtin.value.get(gtinKey(decoded.lookup));
  if (gtinHit !== undefined) return products.value.get(gtinHit);
  const skuHit = bySku.value.get(decoded.lookup.toLowerCase());
  return skuHit !== undefined ? products.value.get(skuHit) : undefined;
}

/** Quantities per stock holder, so variations sharing their parent's stock add up. */
export function stockUse(lines: SaleLine[]) {
  const out = new Map<number, number>();
  for (const l of lines) {
    if (!l.product_id) continue;
    const holder = stockHolder(l.product_id);
    out.set(holder, (out.get(holder) ?? 0) + l.qty);
  }
  return out;
}

/** Quantities sold in pending sales that haven't reached the shop yet, so offline stock counts stay honest. */
export const reserved = computed(() =>
  stockUse(queue.value.filter((q) => q.status === 'pending').flatMap((q) => (q.payload.lines ?? []) as SaleLine[])),
);

/** Products the grid shows: simple products and variable parents, never bare variations. */
export const catalogue = computed(() => {
  const collator = new Intl.Collator(boot.value?.bcp47 || undefined, { numeric: true, sensitivity: 'base' });
  return [...products.value.values()].filter((p) => p.type !== 'variation').sort((a, b) => collator.compare(a.name, b.name));
});

let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** Says something briefly. An `undo` puts its action behind a link in the toast, and buys it a longer moment. */
export function notify(text: string, kind: 'info' | 'error' = 'info', undo?: () => void) {
  // An error stays up its full time, rather than being covered by plain news, while Undo actions stay reachable.
  if (kind === 'info' && !undo && toast.value?.kind === 'error') return;
  toast.value = { text, kind, undo };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (toast.value = null), kind === 'error' || undo ? 6000 : 2500);
}

const CHECKOUT_LOCK_NAME = 'shoptill-checkout';
const CHECKOUT_LOCK_PROBE_MS = 50;
const tabLockId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let lockChannel: BroadcastChannel | null = null;
let checkoutLock: { release: () => void; done: Promise<void>; released: boolean } | null = null;
let wantCheckoutLock = false;
const lockProbeWaiters = new Map<string, (held: boolean) => void>();

function ensureLockChannel(): BroadcastChannel | null {
  if (lockChannel || typeof BroadcastChannel === 'undefined') return lockChannel;
  lockChannel = new BroadcastChannel(CHECKOUT_LOCK_NAME);
  lockChannel.addEventListener('message', (e: MessageEvent<{ type: string; id?: string; owner?: string }>) => {
    const msg = e.data;
    if (!msg) return;
    if (msg.type === 'probe' && msg.id && checkoutLock && !checkoutLock.released) {
      lockChannel?.postMessage({ type: 'held', id: msg.id, owner: tabLockId });
    } else if (msg.type === 'held' && msg.id && msg.owner !== tabLockId) {
      const waiter = lockProbeWaiters.get(msg.id);
      if (waiter) {
        lockProbeWaiters.delete(msg.id);
        waiter(true);
      }
    }
  });
  return lockChannel;
}

/** Acquires an exclusive cross-tab checkout lock so two tabs cannot charge the same cart simultaneously. */
export async function acquireCheckoutLock(): Promise<boolean> {
  if (checkoutLock && !checkoutLock.released) return true;
  if (checkoutLock && checkoutLock.released) await checkoutLock.done;
  wantCheckoutLock = true;

  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return new Promise<boolean>((resolve) => {
      let releaseFn!: () => void;
      const hold = new Promise<void>((r) => {
        releaseFn = r;
      });
      let entry: { release: () => void; done: Promise<void>; released: boolean } | null = null;
      let done: Promise<void> = Promise.resolve();
      done = navigator.locks
        .request(CHECKOUT_LOCK_NAME, { ifAvailable: true }, (lock) => {
          if (!lock || !wantCheckoutLock) {
            resolve(false);
            return;
          }
          entry = { release: releaseFn, done, released: false };
          checkoutLock = entry;
          resolve(true);
          return hold;
        })
        .then(
          () => {
            if (checkoutLock === entry) checkoutLock = null;
          },
          () => {
            if (checkoutLock === entry) checkoutLock = null;
            resolve(false);
          },
        );
    });
  }

  const ch = ensureLockChannel();
  if (ch) {
    const probeId = `${tabLockId}-${Math.random().toString(36).slice(2)}`;
    const conflict = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        lockProbeWaiters.delete(probeId);
        resolve(false);
      }, CHECKOUT_LOCK_PROBE_MS);
      lockProbeWaiters.set(probeId, (held) => {
        clearTimeout(timer);
        resolve(held);
      });
      ch.postMessage({ type: 'probe', id: probeId });
    });
    if (conflict || !wantCheckoutLock) return false;
  }

  checkoutLock = {
    release: () => {
      checkoutLock = null;
      lockChannel?.postMessage({ type: 'released', owner: tabLockId });
    },
    done: Promise.resolve(),
    released: false,
  };
  return true;
}

/** Releases the cross-tab checkout lock held by this tab. */
export function releaseCheckoutLock(): void {
  wantCheckoutLock = false;
  if (!checkoutLock || checkoutLock.released) return;
  checkoutLock.released = true;
  checkoutLock.release();
}

/** Call once saved state has been loaded, so the empty defaults never overwrite it. */
export function persist() {
  setReloadGuard(() => checkingOut.value);
  effect(() => {
    if (!checkingOut.value) flushPendingReload();
  });
  // Other tabs of the till show the same open sale, so a sale paid in one can't be charged again in another.
  const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('shoptill-cart') : null;
  // The cart last taken from another tab, so it isn't sent back. Effects batch their writes, so a flag would be reset too soon.
  let fromTab: Cart | null = null;
  const fromOtherTab = (c: Cart) => {
    fromTab = c;
    cart.value = c;
  };
  tabs?.addEventListener('message', (e: MessageEvent<Cart>) => {
    // Once one change is held, later ones replace it even if they happen to match this tab's sale again.
    if (!checkingOut.value) fromOtherTab(e.data);
    else if (heldCart.value || JSON.stringify(e.data) !== JSON.stringify(cart.value)) heldCart.value = e.data;
  });
  effect(() => {
    const held = heldCart.value;
    if (checkingOut.value || !held) return;
    heldCart.value = null;
    fromOtherTab(held);
  });
  // The open sale survives a reload or a crashed tablet.
  let cartSave: ReturnType<typeof setTimeout> | undefined;
  let first = true;
  effect(() => {
    const value = cart.value;
    if (value !== fromTab && !first) tabs?.postMessage(value);
    if (!first && boot.value && !checkingOut.value) {
      const t = totals(value, boot.value.tax);
      publishCustomerDisplay({
        type: value.lines.length ? 'cart' : 'idle',
        storeName: boot.value.store.store_name,
        currency: boot.value.currency,
        lines: value.lines.map((l, i) => ({
          name: l.name,
          qty: l.qty,
          price: l.price,
          total: t.lines[i]?.display ?? l.price * l.qty,
          discount: l.discount,
        })),
        subtotal: t.displaySubtotal,
        discount: t.displayDiscount,
        tax: t.tax,
        total: t.total,
      });
    }
    first = false;
    clearTimeout(cartSave);
    // An emptied cart is saved at once: a crash just after a sale mustn't bring the sold cart back.
    if (!value.lines.length) void setKv('cart', value);
    else cartSave = setTimeout(() => void setKv('cart', value), 300);
  });
  // The debounce batches a run of taps; a page being closed or replaced mid-batch
  // sends the pending write out with it. Best-effort: a synchronous commit isn't
  // IndexedDB's to give, but the tab staying open a moment longer usually is.
  addEventListener('pagehide', () => {
    clearTimeout(cartSave);
    if (cart.value.lines.length) void setKv('cart', cart.value);
  });

  const media = matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    const t = theme.value;
    document.documentElement.dataset.theme = t === 'dark' || (t === 'system' && media.matches) ? 'dark' : 'light';
  };
  media.addEventListener('change', apply);
  effect(() => {
    const t = theme.value;
    apply();
    try {
      if (t === 'light' || t === 'dark') localStorage.setItem(THEME_STORAGE_KEY, t);
      else localStorage.removeItem(THEME_STORAGE_KEY);
    } catch {
      // Ignore storage errors in restricted contexts.
    }
    void setKv('theme', t);
  });
}

export interface CustomerDisplayPayload {
  type: 'cart' | 'checkout' | 'receipt' | 'idle';
  storeName?: string;
  currency?: Currency;
  lines?: { name: string; qty: number; price: number; total: number; discount: number }[];
  subtotal?: number;
  discount?: number;
  tax?: number;
  total?: number;
  tendered?: number;
  change?: number;
  due?: number;
  receipt?: Receipt | null;
}

const CUSTOMER_DISPLAY_CHANNEL = 'shoptill-customer-display';
const PARKED_CHANNEL = 'shoptill-parked';

let displayChannel: BroadcastChannel | null = null;
let parkedChannel: BroadcastChannel | null = null;

function getDisplayChannel(): BroadcastChannel | null {
  if (!displayChannel && typeof BroadcastChannel !== 'undefined') {
    displayChannel = new BroadcastChannel(CUSTOMER_DISPLAY_CHANNEL);
  }
  return displayChannel;
}

function getParkedChannel(): BroadcastChannel | null {
  if (!parkedChannel && typeof BroadcastChannel !== 'undefined') {
    parkedChannel = new BroadcastChannel(PARKED_CHANNEL);
  }
  return parkedChannel;
}

export function publishCustomerDisplay(payload: CustomerDisplayPayload): void {
  getDisplayChannel()?.postMessage(payload);
}

export function subscribeCustomerDisplay(onMessage: (payload: CustomerDisplayPayload) => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel(CUSTOMER_DISPLAY_CHANNEL);
  const handler = (e: MessageEvent<CustomerDisplayPayload>) => {
    if (e.data) onMessage(e.data);
  };
  ch.addEventListener('message', handler);
  return () => {
    ch.removeEventListener('message', handler);
    ch.close();
  };
}

export function publishParkedChanged(): void {
  getParkedChannel()?.postMessage({ at: Date.now() });
}

export function subscribeParkedChanged(onChange: () => void): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const ch = new BroadcastChannel(PARKED_CHANNEL);
  const handler = () => onChange();
  ch.addEventListener('message', handler);
  return () => {
    ch.removeEventListener('message', handler);
    ch.close();
  };
}
