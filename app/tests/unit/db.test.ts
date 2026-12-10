import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
  transaction: vi.fn(),
  openOpts: null as { blocking?: () => void } | null,
}));
vi.mock('idb', () => ({
  openDB: async (_name: string, _ver: number, opts: { blocking?: () => void }) => {
    mocks.openOpts = opts;
    return { transaction: mocks.transaction };
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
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
