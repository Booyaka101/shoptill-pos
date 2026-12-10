import { api } from '../api';
import type {
  ClientPaymentAdapter,
  PaymentAdapterInfo,
  PaymentAuthorizeCallbacks,
  PaymentAuthorizeRequest,
  PaymentIntentResult,
} from './types';

declare global {
  interface ShopTillExtensionsGlobal {
    registerPaymentAdapter: (adapter: ClientPaymentAdapter) => void;
    _pendingAdapters?: ClientPaymentAdapter[];
  }
  interface Window {
    ShopTillExtensions?: ShopTillExtensionsGlobal;
  }
}

const adapters = new Map<string, ClientPaymentAdapter>();

export function registerPaymentAdapter(adapter: ClientPaymentAdapter): void {
  adapters.set(adapter.id, adapter);
}

export function unregisterPaymentAdapter(id: string): void {
  adapters.delete(id);
}

export function getPaymentAdapter(id: string): ClientPaymentAdapter | undefined {
  return adapters.get(id);
}

export function listPaymentAdapters(): ClientPaymentAdapter[] {
  return [...adapters.values()];
}

/**
 * Creates a server-backed async QR / terminal polling adapter using `/payments/intents`
 * so regional instant-QR and cloud-driven terminals work cleanly through the state machine.
 */
export function createQrPollingAdapter(
  info: PaymentAdapterInfo,
  opts?: { pollMs?: number; timeoutMs?: number },
): ClientPaymentAdapter {
  const pollMs = opts?.pollMs ?? 1500;
  const timeoutMs = opts?.timeoutMs ?? 180_000;
  return {
    id: info.id,
    label: info.label,
    kind: info.kind,
    async authorize(req: PaymentAuthorizeRequest, callbacks?: PaymentAuthorizeCallbacks): Promise<PaymentIntentResult> {
      callbacks?.onStateChange?.('pending');
      let current = await api.createPaymentIntent({
        adapter_id: info.id,
        amount: req.amount,
        currency: req.currency,
        register_id: req.registerId,
        client_id: req.clientId,
        metadata: req.metadata,
      });
      callbacks?.onStateChange?.(current.state, current);
      const deadline = Date.now() + timeoutMs;
      while (current.state === 'pending' || current.state === 'awaiting_customer') {
        if (callbacks?.signal?.aborted) {
          await api.cancelPaymentIntent(info.id, current.intent_id).catch(() => {});
          const cancelled: PaymentIntentResult = { ...current, state: 'cancelled' };
          callbacks.onStateChange?.('cancelled', cancelled);
          return cancelled;
        }
        if (Date.now() >= deadline) {
          await api.cancelPaymentIntent(info.id, current.intent_id).catch(() => {});
          const failed: PaymentIntentResult = { ...current, state: 'failed', error: 'Payment timed out.' };
          callbacks?.onStateChange?.('failed', failed);
          return failed;
        }
        await new Promise((r) => setTimeout(r, pollMs));
        if (callbacks?.signal?.aborted) continue;
        current = await api.getPaymentIntent(info.id, current.intent_id);
        callbacks?.onStateChange?.(current.state, current);
      }
      return current;
    },
    async cancel(intentId: string): Promise<PaymentIntentResult> {
      return await api.cancelPaymentIntent(info.id, intentId);
    },
  };
}

if (typeof window !== 'undefined') {
  const queued = window.ShopTillExtensions?._pendingAdapters ?? [];
  window.ShopTillExtensions = {
    ...(window.ShopTillExtensions ?? {}),
    registerPaymentAdapter,
  };
  for (const a of queued) registerPaymentAdapter(a);
}
