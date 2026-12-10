import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
  getAll: vi.fn(),
  transaction: vi.fn(),
  kvStore: new Map<string, unknown>(),
  parkedRows: [] as Array<{ id: string; label: string; parked_at: number; cart: unknown; user_id?: number }>,
  openOpts: null as { blocking?: () => void } | null,
}));
vi.mock('idb', () => ({
  openDB: async (_name: string, _ver: number, opts: { blocking?: () => void }) => {
    mocks.openOpts = opts;
    return {
      transaction: mocks.transaction,
      get: async (store: string, key: string) => (store === 'kv' ? mocks.kvStore.get(key) : mocks.get(store, key)),
      put: async (store: string, val: unknown, key: string) => {
        mocks.put(store, val, key);
        if (store === 'kv') mocks.kvStore.set(key, val);
      },
      delete: async (store: string, key: string) => {
        mocks.remove(key);
        if (store === 'kv') mocks.kvStore.delete(key);
      },
      getAll: async (store: string) => (store === 'parked' ? mocks.parkedRows : mocks.getAll(store)),
    };
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.kvStore.clear();
  mocks.parkedRows = [];
  mocks.openOpts = null;
  mocks.transaction.mockImplementation(() => ({
    store: { get: mocks.get, delete: mocks.remove, clear: mocks.clear },
    objectStore: () => ({ clear: mocks.clear, delete: mocks.remove }),
    done: Promise.resolve(),
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('conditional token removal', () => {
  it('compares and deletes in the same read/write transaction', async () => {
    const { delKvIf } = await import('../../src/db');
    mocks.get.mockResolvedValue('old-token');
    await delKvIf('token', 'old-token');
    expect(mocks.transaction).toHaveBeenCalledWith('kv', 'readwrite');
    expect(mocks.remove).toHaveBeenCalledWith('token');
  });

  it('keeps the token when another login replaced it', async () => {
    const { delKvIf } = await import('../../src/db');
    mocks.get.mockResolvedValue('new-token');
    await delKvIf('token', 'old-token');
    expect(mocks.remove).not.toHaveBeenCalled();
  });
});

describe('forgetUser and deferred blocking reload', () => {
  it('clears recent, clockSkew, customItems, and requestIds alongside cart and lastSync in forgetUser()', async () => {
    const { forgetUser } = await import('../../src/db');
    await forgetUser();
    expect(mocks.clear).toHaveBeenCalledTimes(2);
    expect(mocks.remove).toHaveBeenCalledWith('cart');
    expect(mocks.remove).toHaveBeenCalledWith('lastSync');
    expect(mocks.remove).toHaveBeenCalledWith('recent');
    expect(mocks.remove).toHaveBeenCalledWith('clockSkew');
    expect(mocks.remove).toHaveBeenCalledWith('customItems');
    expect(mocks.remove).toHaveBeenCalledWith('requestIds');
  });

  it('defers IDB blocking reload while checkout is active and runs it once idle', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    const { db, flushPendingReload, setReloadGuard } = await import('../../src/db');
    await db();
    let busy = true;
    setReloadGuard(() => busy);
    mocks.openOpts?.blocking?.();
    expect(reload).not.toHaveBeenCalled();
    busy = false;
    flushPendingReload();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('checkout session persistence and user-scoped parked carts', () => {
  it('saves, scopes by user_id, and clears CheckoutSession recovery state', async () => {
    const { saveCheckoutSession, getCheckoutSession, clearCheckoutSession } = await import('../../src/db');
    await saveCheckoutSession({
      client_id: 'chk-1',
      cart: { lines: [{ name: 'Coffee', qty: 1 }] },
      payments: [{ method: 'cash', amount: 5 }],
      tip: 1,
      updated_at: 1_700_000_000,
      user_id: 7,
    });
    expect((await getCheckoutSession())?.client_id).toBe('chk-1');
    expect((await getCheckoutSession(7))?.tip).toBe(1);
    expect(await getCheckoutSession(99)).toBeNull();

    await clearCheckoutSession();
    expect(await getCheckoutSession()).toBeNull();
  });

  it('preserves parked cart labels and isolates parked carts per cashier', async () => {
    mocks.parkedRows = [
      { id: 'p-1', label: 'VIP table 4', parked_at: 1000, cart: {}, user_id: 7 },
      { id: 'p-2', label: 'Walk-in hold', parked_at: 1001, cart: {}, user_id: 8 },
      { id: 'p-3', label: 'Sarah - $42.50', parked_at: 1002, cart: {}, user_id: 7 },
    ];
    const { listParkedForUser, countParkedForUser } = await import('../../src/db');
    const user7 = await listParkedForUser(7);
    expect(user7.map((p) => p.label)).toEqual(['VIP table 4', 'Sarah - $42.50']);
    expect(await countParkedForUser(7)).toBe(2);
    expect(await countParkedForUser(8)).toBe(1);
  });
});
