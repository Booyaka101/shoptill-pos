import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientPaymentAdapter, PaymentIntentState } from '../../src/payments';

const apiMocks = vi.hoisted(() => ({
  createPaymentIntent: vi.fn(),
  getPaymentIntent: vi.fn(),
  cancelPaymentIntent: vi.fn(),
}));

vi.mock('../../src/api', async (original) => ({
  ...(await original<typeof import('../../src/api')>()),
  api: {
    createPaymentIntent: apiMocks.createPaymentIntent,
    getPaymentIntent: apiMocks.getPaymentIntent,
    cancelPaymentIntent: apiMocks.cancelPaymentIntent,
  },
}));

vi.mock('../../src/db', () => ({
  getKv: async () => undefined,
  setKv: async () => {},
  delKv: async () => {},
  delKvIf: async () => {},
  forgetUser: async () => {},
  setReloadGuard: vi.fn(),
  flushPendingReload: vi.fn(),
}));

vi.mock('../../src/sync', () => ({
  signOut: vi.fn(),
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ClientPaymentAdapter registry and window extension hook', () => {
  it('registers, lists, fetches, unregisters, and drains queued ShopTillExtensions adapters', async () => {
    const queued: ClientPaymentAdapter = {
      id: 'tyro-queued',
      label: 'Tyro EFTPOS',
      kind: 'terminal',
      authorize: async (req) => ({
        intent_id: 'tyro-1',
        state: 'captured',
        amount: req.amount,
        terminal_tip: 2.5,
        surcharge: 0.45,
      }),
    };
    const win: Record<string, unknown> = {
      ShopTillExtensions: { _pendingAdapters: [queued], registerPaymentAdapter: vi.fn() },
    };
    vi.stubGlobal('window', win);

    const reg = await import('../../src/payments');
    expect(reg.getPaymentAdapter('tyro-queued')).toBe(queued);

    const extAdapter: ClientPaymentAdapter = {
      id: 'stripe-terminal',
      label: 'Stripe Reader',
      kind: 'terminal',
      authorize: async (req) => ({ intent_id: 'pi_1', state: 'authorized', amount: req.amount }),
      capture: async (intentId) => ({ intent_id: intentId, state: 'captured', amount: 20, reference: 'ch_1' }),
    };
    (win.ShopTillExtensions as { registerPaymentAdapter: (a: ClientPaymentAdapter) => void }).registerPaymentAdapter(extAdapter);
    expect(reg.listPaymentAdapters().map((a) => a.id)).toEqual(['tyro-queued', 'stripe-terminal']);

    const auth = await reg.getPaymentAdapter('stripe-terminal')!.authorize({
      amount: 20,
      currency: 'USD',
      clientId: 'sale-1',
    });
    expect(auth.state).toBe('authorized');
    const captured = await reg.getPaymentAdapter('stripe-terminal')!.capture!(auth.intent_id);
    expect(captured).toMatchObject({ state: 'captured', reference: 'ch_1' });

    reg.unregisterPaymentAdapter('tyro-queued');
    reg.unregisterPaymentAdapter('stripe-terminal');
    expect(reg.listPaymentAdapters()).toEqual([]);
  });

  it('drives QR-poll authorize transitions, surfaces terminal_tip/surcharge, and cancels on abort', async () => {
    vi.useFakeTimers();
    const { createQrPollingAdapter } = await import('../../src/payments');
    const adapter = createQrPollingAdapter({ id: 'pix', label: 'Pix QR', kind: 'qr' }, { pollMs: 50 });

    apiMocks.createPaymentIntent.mockResolvedValueOnce({
      intent_id: 'int-100',
      state: 'awaiting_customer',
      amount: 50,
      qr_data: '000201PIX',
    });
    apiMocks.getPaymentIntent
      .mockResolvedValueOnce({ intent_id: 'int-100', state: 'awaiting_customer', amount: 50, qr_data: '000201PIX' })
      .mockResolvedValueOnce({
        intent_id: 'int-100',
        state: 'captured',
        amount: 50,
        terminal_tip: 5,
        surcharge: 1.25,
        reference: 'pix-ref-9',
      });

    const states: PaymentIntentState[] = [];
    const runPromise = adapter.authorize(
      { amount: 50, currency: 'BRL', registerId: 'reg-1', clientId: 'sale-px-1' },
      { onStateChange: (s) => states.push(s) },
    );
    await vi.advanceTimersByTimeAsync(150);
    const res = await runPromise;

    expect(states).toEqual(['pending', 'awaiting_customer', 'awaiting_customer', 'captured']);
    expect(res).toMatchObject({ state: 'captured', terminal_tip: 5, surcharge: 1.25, reference: 'pix-ref-9' });

    // Abort mid-poll triggers server cancel and resolves with 'cancelled'.
    apiMocks.createPaymentIntent.mockResolvedValueOnce({
      intent_id: 'int-101',
      state: 'awaiting_customer',
      amount: 25,
      qr_data: '000201CANCEL',
    });
    apiMocks.cancelPaymentIntent.mockResolvedValueOnce({ intent_id: 'int-101', state: 'cancelled', amount: 25 });
    const ac = new AbortController();
    const cancelStates: PaymentIntentState[] = [];
    const cancelPromise = adapter.authorize(
      { amount: 25, currency: 'BRL', clientId: 'sale-px-2' },
      { signal: ac.signal, onStateChange: (s) => cancelStates.push(s) },
    );
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    await vi.advanceTimersByTimeAsync(60);
    const cancelRes = await cancelPromise;
    expect(cancelRes.state).toBe('cancelled');
    expect(cancelStates).toContain('cancelled');
    expect(apiMocks.cancelPaymentIntent).toHaveBeenCalledWith('pix', 'int-101');
  });
});

describe('kiosk cursor idle hiding and sound AudioContext unlock', () => {
  it('hides cursor after IDLE_CURSOR_MS in kiosk mode and reveals on pointer activity', async () => {
    vi.useFakeTimers();
    const classSet = new Set<string>(['cursor-idle']);
    const listeners = new Map<string, EventListener>();
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      fullscreenElement: null,
      documentElement: {
        classList: {
          add: (...cls: string[]) => cls.forEach((c) => classSet.add(c)),
          remove: (...cls: string[]) => cls.forEach((c) => classSet.delete(c)),
        },
      },
      querySelector: () => null,
      addEventListener: (type: string, fn: EventListener) => listeners.set(type, fn),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('window', {});
    vi.stubGlobal('navigator', {});

    const kioskMod = await import('../../src/kiosk');
    // Does not hide cursor when kiosk mode is off.
    kioskMod.kiosk.value = false;
    kioskMod.hideCursor();
    expect(classSet.has('cursor-hidden')).toBe(false);

    // Hides after IDLE_CURSOR_MS when kiosk mode is active, and reveals immediately on revealCursor/armIdle.
    kioskMod.kiosk.value = true;
    kioskMod.armIdle();
    expect(classSet.has('cursor-hidden')).toBe(false);
    expect(classSet.has('cursor-idle')).toBe(false);

    await vi.advanceTimersByTimeAsync(kioskMod.IDLE_CURSOR_MS + 10);
    expect(classSet.has('cursor-hidden')).toBe(true);

    kioskMod.armIdle();
    expect(classSet.has('cursor-hidden')).toBe(false);
  });

  it('synchronously unlocks and resumes AudioContext with a 1-sample silent buffer', async () => {
    const start = vi.fn();
    const connect = vi.fn();
    const resume = vi.fn().mockResolvedValue(undefined);
    const createBuffer = vi.fn().mockReturnValue({ sample: true });
    const createBufferSource = vi.fn().mockReturnValue({ buffer: null, connect, start });
    class FakeAudioContext {
      state = 'suspended';
      destination = { kind: 'dest' };
      resume = resume;
      createBuffer = createBuffer;
      createBufferSource = createBufferSource;
    }
    vi.stubGlobal('document', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });

    const { unlockAudio } = await import('../../src/sound');
    expect(unlockAudio()).toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(createBuffer).toHaveBeenCalledWith(1, 1, 22050);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith(0);

    // Second call skips duplicate silent-buffer creation once unlocked.
    expect(unlockAudio()).toBe(true);
    expect(createBuffer).toHaveBeenCalledTimes(1);
  });
});
