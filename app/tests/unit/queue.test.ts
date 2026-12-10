import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedOrder } from '../../src/db';

const mocks = vi.hoisted(() => ({
  rows: new Map<string, QueuedOrder>(),
  kv: new Map<string, unknown>(),
  createOrder: vi.fn(),
  stock: vi.fn(),
  orders: vi.fn(),
  enqueueAndClearCart: vi.fn(async (order: QueuedOrder, nextCart: unknown, replaceClientId?: string) => {
    mocks.rows.set(order.client_id, order);
    mocks.kv.set('cart', nextCart);
    if (replaceClientId && replaceClientId !== order.client_id) mocks.rows.delete(replaceClientId);
  }),
}));
vi.mock('../../src/api', async (original) => ({
  ...await original<typeof import('../../src/api')>(),
  api: { createOrder: mocks.createOrder, stock: mocks.stock, orders: mocks.orders },
}));
vi.mock('../../src/db', () => ({
  setReloadGuard: vi.fn(),
  flushPendingReload: vi.fn(),
  getKv: async (key: string) => mocks.kv.get(key),
  setKv: async (key: string, val: unknown) => { mocks.kv.set(key, val); },
  delKv: async (key: string) => { mocks.kv.delete(key); },
  delKvIf: async (key: string, val: unknown) => { if (mocks.kv.get(key) === val) mocks.kv.delete(key); },
  forgetUser: async () => {},
  enqueueAndClearCart: mocks.enqueueAndClearCart,
  db: async () => ({
    getAll: async () => [...mocks.rows.values()],
    put: async (_store: string, q: QueuedOrder) => { mocks.rows.set(q.client_id, q); },
    delete: async (_store: string, id: string) => { mocks.rows.delete(id); },
    transaction: () => ({
      store: {
        get: async (id: string) => mocks.rows.get(id),
        put: async (q: QueuedOrder) => { mocks.rows.set(q.client_id, q); },
        delete: async (id: string) => { mocks.rows.delete(id); },
      },
      done: Promise.resolve(),
    }),
  }),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('window', {});
  mocks.rows.clear();
  mocks.kv.clear();
  for (const id of ['first', 'second']) {
    mocks.rows.set(id, { client_id: id, payload: { client_id: id }, status: 'pending', attempts: 0, created_at: 1, receipt: {} as QueuedOrder['receipt'] });
  }
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllTimers(); });

describe('queued sale failure diagnostics', () => {
  it.each(['network', 'unauthorized', 'rate limited'])('records %s failures without losing the sale or sending the next one', async (kind) => {
    const { ApiError, NetworkError } = await import('../../src/api');
    const error = kind === 'network' ? new NetworkError('Connection lost') : new ApiError(kind, kind === 'unauthorized' ? 401 : 429, 'shoptill_auth');
    mocks.createOrder.mockRejectedValue(error);
    const { flushQueue } = await import('../../src/sync');
    await flushQueue();
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    expect(mocks.rows.get('first')).toMatchObject({ status: 'pending', attempts: 1, error: error.message });
    expect(mocks.rows.get('second')).toMatchObject({ status: 'pending', attempts: 0 });
  });

  it.each([
    [400, 'shoptill_stock', 'failed'],
    [400, 'rest_invalid_param', 'failed'],
    [422, 'woocommerce_invalid', 'failed'],
    [409, 'shoptill_in_progress', 'pending'],
    [403, 'http_error', 'pending'],
    [503, 'shoptill_unavailable', 'pending'],
  ])('classifies %s %s as %s and keeps the payload', async (status, code, expected) => {
    const { ApiError } = await import('../../src/api');
    mocks.createOrder.mockRejectedValue(new ApiError('Try again', status, code));
    const { flushQueue } = await import('../../src/sync');
    await flushQueue();
    expect(mocks.rows.get('first')).toMatchObject({ status: expected, attempts: 1, error: 'Try again', payload: { client_id: 'first' } });
  });

  it('does not call pollStock or pollToPack after a 401 unauthorized failure', async () => {
    const { ApiError } = await import('../../src/api');
    const { signedIn } = await import('../../src/sync');
    signedIn.value = true;
    mocks.rows.set('first', {
      client_id: 'first',
      payload: { client_id: 'first', fulfil: { how: 'collect' } },
      status: 'pending',
      attempts: 0,
      created_at: 1,
      receipt: {} as QueuedOrder['receipt'],
    });
    mocks.createOrder
      .mockResolvedValueOnce({ id: 99, number: '99' })
      .mockRejectedValueOnce(new ApiError('Unauthorized', 401, 'shoptill_auth'));
    const { flushQueue } = await import('../../src/sync');
    await flushQueue();
    expect(mocks.stock).not.toHaveBeenCalled();
    expect(mocks.orders).not.toHaveBeenCalled();
  });

  it('applies exponential backoff on transient failures unless forced', async () => {
    const { ApiError } = await import('../../src/api');
    mocks.createOrder.mockRejectedValue(new ApiError('Rate limited', 429, 'rate_limited'));
    const { flushQueue } = await import('../../src/sync');
    await flushQueue();
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    await flushQueue(false);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    await flushQueue(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
  });

  it('marks retried orders with offline: true, advances past 5xx failures, and dead-letters at MAX_ATTEMPTS', async () => {
    const { ApiError } = await import('../../src/api');
    const { flushQueue, MAX_ATTEMPTS } = await import('../../src/sync');
    expect(MAX_ATTEMPTS).toBe(10);

    // 5xx on first advances to second in the same flush pass.
    mocks.createOrder
      .mockRejectedValueOnce(new ApiError('Bad gateway', 502, 'http_error'))
      .mockResolvedValueOnce({ id: 202, number: '202' });
    await flushQueue(true);
    expect(mocks.createOrder).toHaveBeenCalledTimes(2);
    expect(mocks.rows.get('first')).toMatchObject({ status: 'pending', attempts: 1 });
    expect(mocks.rows.has('second')).toBe(false);

    // Subsequent retries of `first` send `offline: true` and stop at MAX_ATTEMPTS -> dead_letter: true, status: 'failed'.
    mocks.createOrder.mockRejectedValue(new ApiError('Gateway timeout', 504, 'http_error'));
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await flushQueue(true);
    }
    expect(mocks.createOrder.mock.calls[2][0]).toMatchObject({ client_id: 'first', offline: true });
    expect(mocks.rows.get('first')).toMatchObject({
      status: 'failed',
      dead_letter: true,
      attempts: MAX_ATTEMPTS,
      error: `Gateway timeout (stopped after ${MAX_ATTEMPTS} attempts)`,
    });
  });

  it('commits queue + cart atomically via enqueueAndClearCart, scopes by user_id, and strips secrets in exportQueueJson', async () => {
    const { boot } = await import('../../src/state');
    const { enqueue, exportQueueJson, loadQueue } = await import('../../src/sync');
    boot.value = { user: { id: 42, name: 'Cashier' } } as any;
    mocks.rows.set('old-edit', {
      client_id: 'old-edit',
      payload: { client_id: 'old-edit' },
      status: 'failed',
      attempts: 1,
      created_at: 1,
      user_id: 42,
      receipt: {} as QueuedOrder['receipt'],
    });
    mocks.rows.set('other-user', {
      client_id: 'other-user',
      payload: { client_id: 'other-user', lines: [{ product_id: 1, cost: 99 }] },
      status: 'pending',
      attempts: 0,
      created_at: 2,
      user_id: 99,
      receipt: {} as QueuedOrder['receipt'],
    });

    mocks.createOrder.mockRejectedValue(new Error('offline'));
    await enqueue(
      {
        client_id: 'new-order',
        payload: {
          client_id: 'new-order',
          token: 'secret-tok',
          lines: [{ product_id: 1, qty: 1, price: 5, cost: 2.5 }],
        },
        status: 'pending',
        attempts: 0,
        created_at: 10,
        receipt: {} as QueuedOrder['receipt'],
      },
      { clearCart: true, replaceClientId: 'old-edit' },
    );
    expect(mocks.enqueueAndClearCart).toHaveBeenCalledTimes(1);
    expect(mocks.rows.has('old-edit')).toBe(false);
    expect(mocks.rows.get('new-order')?.user_id).toBe(42);
    expect((mocks.kv.get('cart') as { lines: unknown[] }).lines).toEqual([]);

    const scoped = await loadQueue();
    expect(scoped.map((q) => q.client_id)).not.toContain('other-user');
    expect(scoped.map((q) => q.client_id)).toContain('new-order');

    const exported = JSON.parse(await exportQueueJson()) as { orders: Record<string, any>[] };
    const newOrder = exported.orders.find((o) => o.client_id === 'new-order')!;
    expect(newOrder).toBeDefined();
    expect(newOrder.payload.token).toBeUndefined();
    expect(newOrder.payload.lines[0].cost).toBeUndefined();
    expect(exported.orders.some((o) => o.client_id === 'other-user')).toBe(false);
  });
});

describe('state hardening', () => {
  it('excludes failed orders from reserved stock and lets Undo replace error toasts', async () => {
    const { notify, queue, reserved, toast } = await import('../../src/state');
    queue.value = [
      { client_id: 'p', status: 'pending', attempts: 0, created_at: 1, payload: { lines: [{ product_id: 1, qty: 2 }] }, receipt: {} as QueuedOrder['receipt'] },
      { client_id: 'f', status: 'failed', attempts: 1, created_at: 2, payload: { lines: [{ product_id: 1, qty: 5 }] }, receipt: {} as QueuedOrder['receipt'] },
    ];
    expect(reserved.value.get(1)).toBe(2);

    notify('Save failed', 'error');
    notify('Plain info', 'info');
    expect(toast.value).toMatchObject({ kind: 'error', text: 'Save failed' });
    const undo = vi.fn();
    notify('Removed line', 'info', undo);
    expect(toast.value).toMatchObject({ kind: 'info', text: 'Removed line', undo });
  });

  it('acquires and releases cross-tab checkout lock via navigator.locks and BroadcastChannel fallback', async () => {
    let lockHeld = false;
    vi.stubGlobal('navigator', {
      onLine: true,
      locks: {
        request: async (_name: string, _opts: unknown, cb: (lock: unknown) => Promise<void> | void) => {
          if (lockHeld) return cb(null);
          lockHeld = true;
          try {
            await cb({});
          } finally {
            lockHeld = false;
          }
        },
      },
    });
    const state = await import('../../src/state');
    expect(await state.acquireCheckoutLock()).toBe(true);
    expect(lockHeld).toBe(true);
    state.releaseCheckoutLock();
    await Promise.resolve();
    expect(lockHeld).toBe(false);

    vi.resetModules();
    const listeners: ((e: MessageEvent) => void)[] = [];
    vi.stubGlobal('navigator', { onLine: true });
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        addEventListener(_t: string, fn: (e: MessageEvent) => void) {
          listeners.push(fn);
        }
        postMessage(data: { type: string; id?: string }) {
          if (data.type === 'probe') {
            for (const fn of listeners) fn({ data: { type: 'held', id: data.id, owner: 'other-tab' } } as MessageEvent);
          }
        }
      },
    );
    const fallbackState = await import('../../src/state');
    expect(await fallbackState.acquireCheckoutLock()).toBe(false);
  });
});
