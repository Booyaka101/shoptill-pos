import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bootstrap, Product } from '../../src/api';
import { gtinKey } from '../../src/barcode';

const mocks = vi.hoisted(() => ({
  kv: new Map<string, unknown>(),
  productStore: new Map<number, Product>(),
  bootstrap: vi.fn(),
  products: vi.fn(),
  tombstones: vi.fn(),
  stock: vi.fn(),
  pinSwitch: vi.fn(),
  packCounts: vi.fn(),
}));

vi.mock('../../src/api', async (original) => ({
  ...(await original<typeof import('../../src/api')>()),
  api: {
    bootstrap: mocks.bootstrap,
    products: mocks.products,
    tombstones: mocks.tombstones,
    stock: mocks.stock,
    pinSwitch: mocks.pinSwitch,
    packCounts: mocks.packCounts,
  },
}));

vi.mock('../../src/db', () => ({
  setReloadGuard: vi.fn(),
  flushPendingReload: vi.fn(),
  getKv: async (key: string) => mocks.kv.get(key),
  setKv: async (key: string, val: unknown) => {
    mocks.kv.set(key, val);
  },
  delKv: async (key: string) => {
    mocks.kv.delete(key);
  },
  delKvIf: async (key: string, val: unknown) => {
    if (mocks.kv.get(key) === val) mocks.kv.delete(key);
  },
  forgetUser: async () => {},
  db: async () => ({
    getAll: async (store: string) => (store === 'products' ? [...mocks.productStore.values()] : []),
    put: async (store: string, val: Product) => {
      if (store === 'products') mocks.productStore.set(val.id, val);
    },
    delete: async (store: string, id: number) => {
      if (store === 'products') mocks.productStore.delete(id);
    },
    transaction: (store: string) => ({
      store: {
        clear: async () => {
          if (store === 'products') mocks.productStore.clear();
        },
        put: async (val: Product) => {
          if (store === 'products') mocks.productStore.set(val.id, val);
        },
        delete: async (id: number) => {
          if (store === 'products') mocks.productStore.delete(id);
        },
      },
      done: Promise.resolve(),
    }),
  }),
}));

function makeProduct(overrides: Partial<Product> & { id: number; name: string }): Product {
  return {
    parent_id: 0,
    type: 'simple',
    sku: '',
    gtin: '',
    price: 10,
    regular_price: 10,
    on_sale: false,
    tax_status: 'taxable',
    tax_class: '',
    manage_stock: true,
    stock_quantity: 5,
    stock_status: 'instock',
    sold_individually: false,
    image: null,
    category_ids: [],
    ...overrides,
  };
}

function makeBootstrap(userId = 1, userName = 'Cashier One'): Bootstrap {
  return {
    version: '1.0.0',
    server_time: 1_700_001_000,
    currency: { code: 'USD', symbol: '$', position: 'left', thousand_separator: ',', decimal_separator: '.', decimals: 2 },
    tax: {
      enabled: false,
      prices_include_tax: true,
      round_at_subtotal: false,
      rounding_mode: 'half_up',
      rounding_precision: 6,
      price_decimals: 2,
      classes: { '': 'Standard' },
      rates: { '': [] },
    },
    store: { name: 'Shop', address: [], phone: '', footer: '', header: '', tax_number: '', show_sku: true, receipt_paper: '80' },
    user: { id: userId, name: userName, can_refund: true, can_edit: false },
    registers: [{ id: 'reg-1', name: 'Front', outlet: 'Main' }],
    payment_methods: [{ id: 'cash', title: 'Cash', cash: true }],
    categories: [],
    coupons_enabled: false,
    tips_enabled: false,
    may_change_prices: false,
    require_open_shift: false,
    cash_rounding: 'none',
    customer_required: false,
    locale: 'en_US',
    bcp47: 'en-US',
    rtl: false,
    i18n: {},
    features: { barcode: true, pin_switch: true },
  } as unknown as Bootstrap;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', {});
  mocks.kv.clear();
  mocks.productStore.clear();
  mocks.packCounts.mockResolvedValue({ web: 0, later: 0 });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllTimers();
});

describe('catalog scale indices and decoupled stock', () => {
  it('indexes simple products and variations in byGtin and bySku while skipping variable parents', async () => {
    const state = await import('../../src/state');
    const parent = makeProduct({ id: 10, type: 'variable', name: 'T-Shirt', sku: 'SHIRT-PARENT', gtin: '9999999999999', price: null, regular_price: null });
    const variation = makeProduct({ id: 11, parent_id: 10, type: 'variation', name: 'T-Shirt - Large', sku: 'Shirt-L ', gtin: '042100005264' });
    const simpleUpce = makeProduct({ id: 12, name: 'Soda', sku: 'SODA-1', gtin: '01234505' });

    state.products.value = new Map([
      [10, parent],
      [11, variation],
      [12, simpleUpce],
    ]);

    // Variable parent excluded from O(1) sellable indices.
    expect(state.bySku.value.get('shirt-parent')).toBeUndefined();
    expect(state.byGtin.value.get('9999999999999')).toBeUndefined();

    // Variation indexed by lowercased SKU and canonical GTIN key.
    expect(state.bySku.value.get('shirt-l')).toBe(11);
    expect(state.byGtin.value.get(gtinKey('042100005264'))).toBe(11);
    expect(state.lookupByCode('SHIRT-L')?.id).toBe(11);
    expect(state.lookupByCode('42100005264')?.id).toBe(11);

    // UPC-E expands at index and lookup time to its distinct UPC-A (012000003455).
    expect(state.lookupByCode('01234505')?.id).toBe(12);
    expect(state.lookupByCode('012000003455')?.id).toBe(12);
    expect(state.lookupByCode('042100005264')?.id).toBe(11);
  });

  it('reads stock updates from decoupled stockById without cloning the products Map', async () => {
    const state = await import('../../src/state');
    const sync = await import('../../src/sync');
    const p1 = makeProduct({ id: 101, name: 'Beans', stock_quantity: 12, stock_status: 'instock' });
    const p2 = makeProduct({ id: 102, name: 'Service Fee', manage_stock: false, stock_quantity: null, stock_status: 'instock' });
    const initialMap = new Map([
      [101, p1],
      [102, p2],
    ]);
    state.products.value = initialMap;

    expect(state.productStock(p1)).toEqual({ stock_quantity: 12, stock_status: 'instock' });

    mocks.stock.mockResolvedValueOnce({
      full: false,
      seq: 42,
      items: {
        '101': { stock_quantity: 7, stock_status: 'instock' },
        '102': { stock_quantity: 99, stock_status: 'outofstock' },
      },
    });
    await sync.pollStock();

    // Products map identity stayed intact; only stockById and stockSeq changed.
    expect(state.products.value).toBe(initialMap);
    expect(state.stockSeq.value).toBe(42);
    expect(state.productStock(p1)).toEqual({ stock_quantity: 7, stock_status: 'instock' });
    // Non-managed product keeps null quantity while adopting status.
    expect(state.productStock(p2)).toEqual({ stock_quantity: null, stock_status: 'outofstock' });

    // Full delta replaces stale stock entries.
    sync.applyStockDelta({
      full: true,
      seq: 50,
      items: {
        '101': { stock_quantity: 0, stock_status: 'outofstock' },
      },
    });
    expect(state.stockById.value.has(102)).toBe(false);
    expect(state.productStock(p1)).toEqual({ stock_quantity: 0, stock_status: 'outofstock' });
  });

  it('prunes deleted or unpublished products via /catalog/tombstones?since= on incremental sync', async () => {
    const state = await import('../../src/state');
    const sync = await import('../../src/sync');

    const keep = makeProduct({ id: 1, name: 'Keep' });
    const trashed = makeProduct({ id: 2, name: 'Trashed' });
    mocks.productStore.set(1, keep);
    mocks.productStore.set(2, trashed);
    state.products.value = new Map([
      [1, keep],
      [2, trashed],
    ]);
    state.lastSync.value = 1_700_000_000;
    mocks.kv.set('tombstoneSeq', 5);

    mocks.bootstrap.mockResolvedValue(makeBootstrap());
    mocks.products.mockResolvedValue({ products: [], next_after: null });
    mocks.tombstones.mockResolvedValue({ ids: [2, 999], seq: 8 });

    await sync.syncCatalogue(false);

    expect(mocks.tombstones).toHaveBeenCalledWith(5);
    expect(state.products.value.has(1)).toBe(true);
    expect(state.products.value.has(2)).toBe(false);
    expect(mocks.productStore.has(2)).toBe(false);
    expect(mocks.kv.get('tombstoneSeq')).toBe(8);
  });

  it('preserves product catalog and stockById cache on fast pinSwitch()', async () => {
    const state = await import('../../src/state');
    const sync = await import('../../src/sync');

    const initialBoot = makeBootstrap(1, 'Alice');
    state.boot.value = initialBoot;
    const item = makeProduct({ id: 77, name: 'Croissant', stock_quantity: 10 });
    const cachedCatalog = new Map([[77, item]]);
    state.products.value = cachedCatalog;
    state.stockById.value = new Map([[77, { stock_quantity: 8, stock_status: 'instock' }]]);
    state.lastSync.value = 1_700_000_500;
    state.cart.value = { ...state.cart.value, note: 'Old cashier cart' };

    const nextUser = { id: 2, name: 'Bob', can_refund: false, can_edit: true };
    mocks.pinSwitch.mockResolvedValue({ token: 'tok-bob', user: nextUser });
    mocks.bootstrap.mockResolvedValue(makeBootstrap(2, 'Bob'));

    const switched = await sync.pinSwitch('2468');
    expect(switched).toEqual(nextUser);
    expect(mocks.kv.get('token')).toBe('tok-bob');
    expect(state.boot.value?.user.name).toBe('Bob');
    expect(state.cart.value.note).toBe('');
    // Catalog map, stock cache, and lastSync survive PIN handoff without a full catalog redownload.
    expect(state.products.value).toBe(cachedCatalog);
    expect(state.stockById.value.get(77)?.stock_quantity).toBe(8);
    expect(state.lastSync.value).toBe(1_700_000_500);
  });

  it('updates productStock(p) in saveEdited() even when stockById holds a prior cached count', async () => {
    const state = await import('../../src/state');
    const sync = await import('../../src/sync');

    const initial = makeProduct({ id: 205, name: 'Espresso Beans', stock_quantity: 5, stock_status: 'instock' });
    mocks.productStore.set(205, initial);
    state.products.value = new Map([[205, initial]]);
    state.stockById.value = new Map([[205, { stock_quantity: 5, stock_status: 'instock' }]]);
    expect(state.productStock(initial)).toEqual({ stock_quantity: 5, stock_status: 'instock' });

    const edited = makeProduct({ id: 205, name: 'Espresso Beans', stock_quantity: 20, stock_status: 'instock' });
    await sync.saveEdited(edited);

    expect(state.productStock(edited)).toEqual({ stock_quantity: 20, stock_status: 'instock' });
    expect(state.stockById.value.get(205)).toEqual({ stock_quantity: 20, stock_status: 'instock' });
    expect(mocks.productStore.get(205)?.stock_quantity).toBe(20);
  });
});
