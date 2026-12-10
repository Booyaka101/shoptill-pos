export type PaymentAdapterKind = 'terminal' | 'qr' | 'wallet';

export type PaymentIntentState =
  | 'idle'
  | 'pending'
  | 'awaiting_customer'
  | 'authorized'
  | 'captured'
  | 'cancelled'
  | 'failed';

export interface PaymentAdapterInfo {
  id: string;
  label: string;
  kind: PaymentAdapterKind;
  capabilities?: string[];
}

export interface PaymentAuthorizeRequest {
  amount: number;
  currency: string;
  registerId?: string;
  clientId: string;
  metadata?: Record<string, unknown>;
}

export interface PaymentIntentResult {
  intent_id: string;
  state: PaymentIntentState;
  amount: number;
  currency?: string;
  qr_data?: string;
  reference?: string;
  terminal_tip?: number;
  surcharge?: number;
  error?: string;
}

export interface PaymentAuthorizeCallbacks {
  onStateChange?: (state: PaymentIntentState, info?: Partial<PaymentIntentResult>) => void;
  signal?: AbortSignal;
}

export interface ClientPaymentAdapter {
  readonly id: string;
  readonly label: string;
  readonly kind: PaymentAdapterKind;
  authorize(req: PaymentAuthorizeRequest, callbacks?: PaymentAuthorizeCallbacks): Promise<PaymentIntentResult>;
  cancel?(intentId: string): Promise<PaymentIntentResult | void>;
  capture?(intentId: string): Promise<PaymentIntentResult>;
}
