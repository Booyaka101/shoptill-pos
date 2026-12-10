import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedOrder } from '../../src/db';

const mocks = vi.hoisted(() => ({
  rows: new Map<string, QueuedOrder>(),
  createOrder: vi.fn(),
  stock: vi.fn(),
  orders: vi.fn(),
}));
vi.mock('../../src/api', async (original) => ({
  ...await original<typeof import('../../src/api')>(),
  api: { createOrder: mocks.createOrder, stock: mocks.stock, orders: mocks.orders },
}));
vi.mock('../../src/db', () => ({
  setReloadGuard: vi.fn(),
  flushPendingReload: vi.fn(),
  getKv: async () => undefined,
  setKv: async () => {},
  delKv: async () => {},
  delKvIf: async () => {},
  forgetUser: async () => {},
  db: async () => ({
    getAll: async () => [...mocks.rows.values()],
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
