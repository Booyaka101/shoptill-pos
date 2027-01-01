import type { ScaleBarcodeRule } from './barcode';
import type { FiscalLedgerEntry, FiscalReceiptInfo, FiscalVerifyResult, ReprintResponse, TaxBreakdownRow } from './fiscal/types';
import type { PaymentAdapterInfo, PaymentIntentResult } from './payments/types';
import type { TaxConfig } from './totals';

declare global {
  interface Window {
    SHOPTILL?: {
      restRoot: string;
      appUrl: string;
      swUrl: string;
      version: string;
      shopName: string;
      locale?: string;
      bcp47?: string;
      rtl?: boolean;
      i18n?: Record<string, string>;
    };
  }
}

export const config = window.SHOPTILL ?? {
  restRoot: '/wp-json/shoptill/v1/',
  appUrl: '/',
  swUrl: '/sw.js',
  version: 'dev',
  shopName: 'Dev shop',
};

export interface Product {
  id: number;
  parent_id: number;
  type: 'simple' | 'variable' | 'variation';
  name: string;
  sku: string;
  gtin: string;
  price: number | null;
  regular_price: number | null;
  on_sale: boolean;
  tax_status: 'taxable' | 'shipping' | 'none';
  tax_class: string;
  manage_stock: boolean;
  stock_quantity: number | null;
  /** The product holding the stock: a variation can sell from its parent's. */
  stock_id?: number | null;
  stock_status: string;
  /** Missing on products cached before the till synced it. */
  backorders?: boolean;
  sold_individually: boolean;
  image: string | null;
  category_ids: number[];
  /** Featured in WooCommerce, shown first on the till. */
  pinned?: boolean;
  /** Unit cost from the shop's cost-of-goods plugin, for staff who may edit products. */
  cost?: number | null;
  attributes?: Record<string, string>;
  variation_ids?: number[];
  /** True when the product accepts variable-price scale labels. */
  variable_price?: boolean;
  /** Minimum customer age required to buy this item, if age-restricted. */
  min_age?: number | null;
  age_restricted?: boolean;
  low_stock_amount?: number | null;
}

export interface CreateProductInput {
  name: string;
  price: number;
  sku?: string;
  gtin?: string;
  tax_class?: string;
  manage_stock?: boolean;
  stock_quantity?: number | null;
  category_ids?: number[];
}

export interface Register {
  id: string;
  name: string;
  outlet: string;
}

export interface User {
  id: number;
  name: string;
  can_refund: boolean;
  /** May change prices and stock from the till. */
  can_edit?: boolean;
  /** Sees web orders and moves them along. */
  can_manage_orders?: boolean;
  /** May move a customer to another email. */
  can_edit_users?: boolean;
}

export interface StoreInfo {
  store_name: string;
  address: string[];
  logo: string;
  header: string;
  footer: string;
  phone: string;
  tax_number: string;
  show_sku: boolean;
  width: '80' | '58' | 'a4';
}

export interface Currency {
  code: string;
  symbol: string;
  position: 'left' | 'right' | 'left_space' | 'right_space';
  decimals: number;
  decimal_separator: string;
  thousand_separator: string;
}

export interface Bootstrap {
  user: User;
  store: StoreInfo;
  registers: Register[];
  payment_methods: Record<string, string>;
  allow_oversell: boolean;
  pay_later: boolean;
  /** Whether the charge screen offers a tip. */
  tips?: boolean;
  /** Whether this account may change an item's price or discount it at the till. */
  may_change_prices: boolean;
  tax: TaxConfig;
  categories: { id: number; name: string; parent: number }[];
  currency: Currency;
  server_time: number;
  /** Plugin version on the server; a newer one than this page was built with means a reload is due. */
  version: string;
  /** The shop's offset from UTC in seconds, so "today" means the shop's day, not the device's. */
  utc_offset: number;
  /** Named shop timezone, when available, so historical times follow daylight-saving rules. */
  timezone?: string;
  /** Whether a cost-of-goods plugin is active, so costs and profit can be shown to staff. */
  cogs?: boolean;
  /** Countries the shop sells to, by code. Missing from a bootstrap cached by an older version. */
  countries?: Record<string, string>;
  ship_countries?: string[];
  base_country?: string;
  /** Country-keyed states/provinces map. */
  states?: Record<string, Record<string, string>>;
  country_locale?: Record<string, unknown>;
  address_formats?: Record<string, string>;
  /** Capability flags for the signed-in user. */
  caps?: {
    change_prices?: boolean;
    custom_items?: boolean;
    exempt_tax?: boolean;
    [key: string]: boolean | undefined;
  };
  scale_rules?: ScaleBarcodeRule[];
  locale?: string;
  bcp47?: string;
  rtl?: boolean;
  i18n?: Record<string, string>;
  cash_rounding?: 'none' | '5c';
  active_shift?: ShiftRecord | null;
  default_low_stock?: number;
}

export interface CreditNotePayload {
  number: string;
  order_id: number;
  refund_id: number;
  reason: string;
  total: number;
  tax_total: number;
  payments: { method: string; amount: number; label?: string }[];
  created_at: number;
}

export interface ExchangeRefundSummary {
  id: number;
  order_id: number;
  amount: number;
  reason: string;
  credit_note_number: string;
}

export interface ExchangeResponse {
  refund: ExchangeRefundSummary | null;
  order: Order;
  net_due: number;
  credit_note?: CreditNotePayload | null;
}

export interface ShiftMovement {
  id?: string;
  type: 'in' | 'out';
  amount: number;
  note?: string;
  client_id?: string;
  cashier_id?: number;
  cashier_name?: string;
  at: number;
}

export interface ShiftRecord {
  id: number;
  register_id: string;
  outlet_id?: string;
  status: 'open' | 'closed';
  opened_by: number;
  opened_by_name?: string;
  opened_at: number;
  opening_float: number;
  closed_by?: number | null;
  closed_by_name?: string | null;
  closed_at?: number | null;
  counted_cash?: number | null;
  expected_cash?: number | null;
  variance?: number | null;
  variance_note?: string;
  denominations?: Record<string, number>;
  blind?: boolean;
  cash_in?: number;
  cash_out?: number;
  cash_sales?: number;
  cash_refunds?: number;
  movements?: ShiftMovement[];
}

export interface StockEntry {
  stock_quantity: number | null;
  stock_status: string;
}

export interface StockDeltaResponse {
  seq: number;
  full: boolean;
  items: Record<string, StockEntry>;
}

export interface TombstonesResponse {
  seq: number;
  ids: number[];
}

export interface PackCountsResponse {
  web: number;
  later: number;
  newest_web_id?: number;
  newest_web_number?: string;
}

export interface Address {
  address_1: string;
  address_2: string;
  city: string;
  postcode: string;
  state: string;
  country: string;
}

export interface ShipTo extends Address {
  first_name: string;
  last_name: string;
  phone: string;
  company?: string;
}

export interface Customer {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  company?: string;
  tax_id?: string;
  is_vat_exempt?: boolean;
  /** Missing on customers cached before the till kept addresses. */
  address?: Address;
}

export interface CustomerProfile extends Customer {
  order_count: number;
  total_spent: number;
}

export interface Payment {
  method: string;
  label?: string;
  amount: number;
  tendered?: number;
  change?: number;
  reference?: string;
  terminal_tip?: number;
  surcharge?: number;
  adapter_id?: string;
  intent_id?: string;
}

export interface OrderItem {
  id: number;
  product_id: number;
  name: string;
  sku: string;
  qty: number;
  qty_refunded: number;
  subtotal: number;
  subtotal_tax: number;
  total: number;
  total_tax: number;
  /** Tax by rate, which a refund rounds one by one. */
  taxes: number[];
  refunded: number;
  /** Tax refunded so far, by rate in the same order as taxes. */
  tax_refunded: number[];
  meta: { key: string; value: string }[];
}

export interface OrderSummary {
  id: number;
  number: string;
  status: string;
  date: number | null;
  total: number;
  refunded: number;
  customer: string;
  payment: string;
  pos: boolean;
  client_id: string;
  item_count: number;
  shipping_method: string;
  /** A till sale handed over later. */
  fulfil: '' | 'collect' | 'deliver';
}

export interface Order extends OrderSummary {
  items: OrderItem[];
  coupons: { code: string; discount: number }[];
  subtotal: number;
  /** The shipping line, which a till delivery charge or a web checkout adds. */
  shipping_total: number;
  shipping_tax: number;
  fees?: { name: string; total: number; total_tax: number }[];
  discount_total: number;
  discount_tax: number;
  total_tax: number;
  taxes: { label: string; amount: number }[];
  prices_include_tax: boolean;
  payments: Payment[];
  refunds: {
    id: number;
    amount: number;
    reason: string;
    date: number | null;
    method: string;
    payments?: { method: string; amount: number }[];
    credit_note?: CreditNotePayload;
  }[];
  credit_note?: CreditNotePayload;
  fiscal?: FiscalReceiptInfo;
  tax_breakdown?: TaxBreakdownRow[];
  remaining_refund: number;
  /** Still to pay on a sale put on account or synced underpaid. */
  owed: number;
  tax_exempt?: boolean;
  customer_tax_exempt?: boolean;
  email: string;
  phone: string;
  billing_address: string[];
  shipping_address: string[];
  note: string;
  notes: { id: number; content: string; customer: boolean; date: number | null; by: string }[];
  register: Register | null;
  cashier: number;
  cashier_name: string;
}

export interface Summary {
  date: string;
  register_id: string;
  totals: {
    orders: number;
    items: number;
    gross: number;
    tax: number;
    discounts: number;
    refunds: number;
    net: number;
    owed: number;
    repaid: number;
    web_refunds: number;
    paid_in: number;
    paid_out: number;
    /** Delivery charges with their tax, which the product breakdown leaves out. */
    shipping: number;
    /** Gratuities, separate from product sales. Missing on older servers. */
    tips?: number;
    /** Staff only: what the day's sales cost, the profit on them, and what was sold with no cost known. */
    cost?: number;
    profit?: number;
    margin?: number;
    uncosted?: number;
  };
  by_method: { method: string; label: string; sales: number; refunds: number }[];
  by_product: { key: string; name: string; sku: string; qty: number; refunded: number; sales: number; cost?: number | null; uncosted?: boolean }[];
  by_cashier: { id: number; name: string; orders: number; sales: number }[];
  by_tax?: { rate_id: number; label: string; rate: number; net: number; tax: number; gross: number }[];
  closes: DrawerClose[];
  cash_moves: CashMove[];
}

/** Cash put into the drawer, or taken out when negative, outside a sale. */
export interface CashMove {
  register_id: string;
  amount: number;
  reason: string;
  cashier: number;
  cashier_name: string;
  at: number;
  /** Set when it was made after the drawer was last counted, so that count didn't see it. */
  after_close?: boolean;
}

export interface DrawerClose {
  register_id: string;
  float: number;
  counted: number;
  expected: number;
  difference: number;
  cashier: number;
  cashier_name: string;
  at: number;
}

/** The request never reached WordPress: offline, DNS, timeout. */
export class NetworkError extends Error {}

/** WordPress answered with an error. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

let token: string | null = null;
let onUnauthorized: () => void = () => {};
let useFallbackAuth = false;

export function setToken(value: string | null) {
  token = value;
}

export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export function isFallbackAuth() {
  return useFallbackAuth;
}

export function setAuthFallback(on: boolean) {
  useFallbackAuth = on;
}

async function sendRequest(
  path: string,
  init: { method?: string; body?: unknown; timeout?: number },
  sent: string | null,
  fallbackAuth: boolean,
): Promise<{ res: Response; json: any }> {
  const controller = new AbortController();
  // Covers reading the body too: a connection that dies half way through an answer must not hang the till.
  const timer = setTimeout(() => controller.abort(), init.timeout ?? 20_000);
  let res: Response;
  let json: any = null;
  try {
    const headers: Record<string, string> = {};
    if (sent) headers[fallbackAuth ? 'X-ShopTill-Auth' : 'Authorization'] = `Basic ${sent}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    res = await fetch(config.restRoot + path, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
      credentials: 'omit',
    });
    try {
      json = await res.json();
    } catch (e) {
      // Hosts sometimes answer a failed request with an HTML error page. A good answer cut short is lost.
      if (res.ok) throw e;
    }
  } catch {
    throw new NetworkError(
      controller.signal.aborted
        ? "The shop didn't answer in time. Check the connection and try again."
        : "Couldn't reach the shop. Check the connection and try again.",
    );
  } finally {
    clearTimeout(timer);
  }
  return { res, json };
}

export async function request<T>(path: string, init: { method?: string; body?: unknown; timeout?: number } = {}): Promise<T> {
  const sent = token;
  let { res, json } = await sendRequest(path, init, sent, useFallbackAuth);
  if (!res.ok && res.status === 401 && sent && !useFallbackAuth && path !== 'auth/login') {
    // Some Apache CGI/FastCGI/LiteSpeed hosts strip Authorization: Basic; retry once with X-ShopTill-Auth.
    const retry = await sendRequest(path, init, sent, true);
    res = retry.res;
    json = retry.json;
    if (res.ok) useFallbackAuth = true;
  }
  if (!res.ok) {
    // A request the last user sent says nothing about whoever has signed in since.
    if (res.status === 401 && sent && sent === token) onUnauthorized();
    throw new ApiError(json?.message ?? `Request failed (${res.status})`, res.status, json?.code ?? 'http_error', json?.data ?? {});
  }
  return json as T;
}

export const api = {
  probe: () =>
    request<{ ok: boolean; auth_header?: boolean; fallback_header?: boolean; authenticated?: boolean; app_passwords?: boolean; multisite?: boolean }>('auth/probe'),
  login: (username: string, password: string, device: string) =>
    request<{ token: string; user: User }>('auth/login', { body: { username, password, device } }),
  rotate: () => request<{ token: string; created_at?: number; expires_at?: number; user: User }>('auth/rotate', { body: {} }),
  setPin: (pin: string) => request<{ ok: boolean }>('auth/pin', { body: { pin } }),
  pinSwitch: (pin: string, registerId?: string, userId?: number) =>
    request<{ token: string; user: User; created_at?: number; expires_at?: number }>('auth/pin-switch', {
      body: { pin, ...(registerId ? { register_id: registerId } : {}), ...(userId ? { user_id: userId } : {}) },
    }),
  logout: () => request('auth/logout', { body: {} }),
  bootstrap: () => request<Bootstrap>('bootstrap'),
  products: (after: number, modifiedAfter?: number, perPage = 500) =>
    request<{ products: Product[]; next_after: number | null }>(
      `products?per_page=${perPage}&after=${after}${modifiedAfter ? `&modified_after=${modifiedAfter}` : ''}`,
      { timeout: 60_000 },
    ),
  createProduct: (body: CreateProductInput) => request<Product>('products', { body }),
  productIds: () => request<number[]>('products/ids', { timeout: 60_000 }),
  tombstones: (since: number) => request<TombstonesResponse>(`catalog/tombstones?since=${since}`),
  updateProduct: (id: number, body: unknown) => request<Product>(`products/${id}`, { body }),
  stock: (since?: number) =>
    request<StockDeltaResponse | { id: number; stock_quantity: number | null; stock_status: string }[]>(
      since !== undefined ? `stock?since=${since}` : 'stock',
    ),
  customers: (search: string) => request<Customer[]>(`customers?search=${encodeURIComponent(search)}`),
  createCustomer: (c: Omit<Customer, 'id'>) => request<Customer>('customers', { body: c }),
  customer: (id: number) => request<CustomerProfile>(`customers/${id}`),
  updateCustomer: (id: number, c: Partial<Omit<Customer, 'id'>>) => request<CustomerProfile>(`customers/${id}`, { body: c }),
  preview: (body: unknown) =>
    request<{ coupons: { code: string; discount: number }[]; lines: { coupon_discount: number }[] }>('orders/preview', { body }),
  createOrder: (body: unknown) => request<Order>('orders', { body, timeout: 45_000 }),
  orders: (search: string, page: number, source: 'pos' | 'web' | 'all' | 'later', status = '', customerId = 0) =>
    request<{ orders: OrderSummary[]; total: number; total_pages: number }>(
      `orders?search=${encodeURIComponent(search)}&page=${page}&source=${source}&status=${status}${customerId ? `&customer_id=${customerId}` : ''}`,
    ),
  packCounts: () => request<PackCountsResponse>('orders/pack-counts'),
  order: (id: number) => request<Order>(`orders/${id}`),
  refund: (id: number, body: unknown) => request<Order>(`orders/${id}/refund`, { body }),
  exchange: (
    id: number,
    body: {
      return_items: { item_id: number; qty: number; restock?: boolean }[];
      new_lines: unknown[];
      payments?: unknown[];
      refund_method?: string;
      reason?: string;
      register_id?: string;
      client_id?: string;
      customer_id?: number;
    },
  ) => request<ExchangeResponse>(`orders/${id}/exchange`, { body }),
  pay: (id: number, body: unknown) => request<Order>(`orders/${id}/pay`, { body }),
  setStatus: (id: number, status: string) => request<Order>(`orders/${id}/status`, { body: { status } }),
  addNote: (id: number, body: { note: string; customer: boolean; request_id: string }) => request<Order>(`orders/${id}/note`, { body }),
  email: (id: number, email: string) => request<{ ok: boolean }>(`orders/${id}/email`, { body: { email } }),
  summary: (date: string, registerId: string) =>
    request<Summary>(`reports/summary?date=${date}&register_id=${encodeURIComponent(registerId)}`),
  closeDrawer: (body: { date: string; register_id: string; float: number; counted: number; request_id: string }) => request<DrawerClose>('reports/close', { body }),
  moveCash: (body: { date: string; register_id: string; amount: number; reason: string; request_id: string }) => request<CashMove>('reports/cash', { body }),
  currentShift: (registerId: string) => request<{ shift: ShiftRecord | null }>(`shifts/current?register_id=${encodeURIComponent(registerId)}`),
  openShift: (body: { register_id: string; opening_float: number }) => request<{ shift: ShiftRecord }>('shifts/open', { body }),
  shiftCashMove: (id: number, body: { type: 'in' | 'out'; amount: number; note?: string; client_id?: string }) =>
    request<{ shift: ShiftRecord; movement: ShiftMovement }>(`shifts/${id}/cash-move`, { body }),
  closeShift: (id: number, body: { counted_cash: number; variance_note?: string; denominations?: Record<string, number>; blind?: boolean }) =>
    request<{ shift: ShiftRecord }>(`shifts/${id}/close`, { body }),
  shifts: (registerId?: string, limit = 20) =>
    request<{ shifts: ShiftRecord[] }>(`shifts?limit=${limit}${registerId ? `&register_id=${encodeURIComponent(registerId)}` : ''}`),
  reprintOrder: (id: number) => request<ReprintResponse>(`orders/${id}/reprint`, { body: {} }),
  fiscalLedger: (registerId?: string, limit = 50) =>
    request<{ entries: FiscalLedgerEntry[] }>(`fiscal/ledger?limit=${limit}${registerId ? `&register_id=${encodeURIComponent(registerId)}` : ''}`),
  fiscalVerify: (registerId?: string) =>
    request<FiscalVerifyResult>(`fiscal/verify${registerId ? `?register_id=${encodeURIComponent(registerId)}` : ''}`),
  paymentAdapters: () => request<{ adapters: PaymentAdapterInfo[] }>('payments/adapters'),
  createPaymentIntent: (body: {
    adapter_id: string;
    amount: number;
    currency?: string;
    register_id?: string;
    client_id?: string;
    metadata?: Record<string, unknown>;
  }) => request<PaymentIntentResult>('payments/intents', { body }),
  getPaymentIntent: (adapterId: string, id: string) =>
    request<PaymentIntentResult>(`payments/intents/${encodeURIComponent(id)}?adapter_id=${encodeURIComponent(adapterId)}`),
  cancelPaymentIntent: (adapterId: string, id: string) =>
    request<PaymentIntentResult>(`payments/intents/${encodeURIComponent(id)}/cancel`, { body: { adapter_id: adapterId } }),
  paymentToken: (adapterId: string, registerId?: string) =>
    request<{ token: string; expires_at?: number }>('payments/token', {
      body: { adapter_id: adapterId, ...(registerId ? { register_id: registerId } : {}) },
    }),
};
