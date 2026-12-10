// Mirrors how WooCommerce totals an order (WC_Abstract_Order::calculate_totals and WC_Tax), so the
// till can show the exact total offline. The server recalculates and its answer is authoritative.

import type { OrderItem } from './api';
import type { TaxBreakdownRow } from './fiscal/types';

export interface TaxRate {
  id: number;
  rate: number;
  label: string;
  compound: boolean;
}

export interface TaxConfig {
  enabled: boolean;
  prices_include_tax: boolean;
  round_at_subtotal: boolean;
  rounding_mode: 'half_up' | 'half_down';
  rounding_precision: number;
  price_decimals: number;
  classes: Record<string, string>;
  rates: Record<string, TaxRate[]>;
  shipping_tax_class?: string;
  shipping_rates?: Record<string, TaxRate[]>;
}

export interface TaxBreakdownItem {
  id: number;
  label: string;
  rate: number;
  net: number;
  tax: number;
  gross: number;
}

export interface TotalsLine {
  /** Unit price in the shop's price terms (tax inclusive when the shop enters prices with tax). */
  price: number;
  qty: number;
  taxable: boolean;
  taxClass: string;
  /** Manual discount for the whole line, in shop price terms. */
  discount: number;
  /** Coupon discount for the whole line as reported by the server preview, in shop price terms. */
  couponDiscount: number;
}

export interface LineResult {
  subtotalEx: number;
  totalEx: number;
  taxes: Record<number, number>;
  /** What the customer sees for the line after discounts, in shop price terms, rounded. */
  display: number;
  /** Line before discounts, in shop price terms, rounded. */
  displaySubtotal: number;
}

export interface Totals {
  lines: LineResult[];
  subtotal: number;
  discount: number;
  taxLines: { id: number; label: string; amount: number }[];
  taxBreakdown: TaxBreakdownItem[];
  tax: number;
  total: number;
  /** Subtotal and discount in shop price terms, for display. */
  displaySubtotal: number;
  displayDiscount: number;
  /** The delivery charge, once a sale is marked to deliver with one, in shop price terms. */
  shipping: { display: number; tax: number } | null;
}

/**
 * What refunding these quantities gives back, worked out the way the refund on the server does: each
 * line and tax rate rounded on its own, and the last units back taking whatever is left of the line.
 */
export function refundTotal(items: OrderItem[], qty: Record<number, number>, dp: number): number {
  let sum = 0;
  for (const item of items) {
    const n = qty[item.id] ?? 0;
    if (!n) continue;
    const last = n >= item.qty - item.qty_refunded;
    const share = n / item.qty;
    sum += phpRound(last ? item.total - item.refunded : item.total * share, dp);
    item.taxes.forEach((tax, k) => (sum += phpRound(last ? tax - (item.tax_refunded[k] ?? 0) : tax * share, dp)));
  }
  return phpRound(sum, dp);
}

/** PHP's round(): pre-rounds to 15 significant digits to absorb binary noise, then rounds half up or down. */
export function phpRound(value: number, precision = 0, mode: 'half_up' | 'half_down' = 'half_up'): number {
  if (!Number.isFinite(value) || value === 0) return value;
  const factor = 10 ** precision;
  const sign = value < 0 ? -1 : 1;
  const scaled = Number((Math.abs(value) * factor).toPrecision(15));
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded: number;
  if (diff > 0.5) rounded = floor + 1;
  else if (diff < 0.5) rounded = floor;
  else rounded = mode === 'half_up' ? floor + 1 : floor;
  return sign * Number((rounded / factor).toFixed(Math.max(0, precision)));
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function calcInclusive(price: number, rates: TaxRate[], precision: number): Record<number, number> {
  const taxes: Record<number, number> = {};
  const regular: TaxRate[] = [];
  const compound: TaxRate[] = [];
  for (const r of rates) {
    taxes[r.id] = 0;
    (r.compound ? compound : regular).push(r);
  }
  let nonCompound = price;
  for (const r of [...compound].reverse()) {
    const amount = nonCompound - nonCompound / (1 + r.rate / 100);
    taxes[r.id] += amount;
    nonCompound -= amount;
  }
  const regularRate = 1 + sum(regular.map((r) => r.rate)) / 100;
  for (const r of regular) {
    const theRate = r.rate / 100 / regularRate;
    const net = price - theRate * nonCompound;
    taxes[r.id] += price - net;
  }
  for (const id in taxes) taxes[id] = phpRound(taxes[id], precision);
  return taxes;
}

function calcExclusive(price: number, rates: TaxRate[], precision: number): Record<number, number> {
  const taxes: Record<number, number> = {};
  for (const r of rates) {
    if (!r.compound) taxes[r.id] = (taxes[r.id] ?? 0) + price * (r.rate / 100);
  }
  let preCompound = sum(Object.values(taxes));
  for (const r of rates) {
    if (!r.compound) continue;
    taxes[r.id] = (taxes[r.id] ?? 0) + (price + preCompound) * (r.rate / 100);
    preCompound = sum(Object.values(taxes));
  }
  for (const id in taxes) taxes[id] = phpRound(taxes[id], precision);
  return taxes;
}

function resolveShippingTaxClass(lines: TotalsLine[], cfg: TaxConfig): string {
  const cls = cfg.shipping_tax_class ?? '';
  if (cls !== 'inherit') return cls;
  const taxableClasses = new Set(lines.filter((l) => l.taxable).map((l) => l.taxClass));
  if (!taxableClasses.size) return '';
  const rateMap = cfg.shipping_rates ?? cfg.rates;
  const order = ['', ...Object.keys(cfg.classes).filter((k) => k !== ''), ...taxableClasses];
  for (const slug of order) {
    if (taxableClasses.has(slug) && (rateMap[slug]?.length ?? 0) > 0) return slug;
  }
  return taxableClasses.has('') ? '' : [...taxableClasses][0];
}

export function calculate(lines: TotalsLine[], cfg: TaxConfig, deliveryCharge = 0, exempt = false): Totals {
  const dp = cfg.price_decimals;
  const prec = cfg.rounding_precision;
  const inclusive = cfg.enabled && cfg.prices_include_tax;
  const roundItem = (v: number) => (cfg.round_at_subtotal ? v : phpRound(v, dp));
  const roundTax = (v: number) => (cfg.round_at_subtotal ? v : phpRound(v, dp, cfg.rounding_mode));

  const rateMeta = new Map<number, { label: string; rate: number }>();
  const cartTaxes = new Map<number, number>();
  const cartNets = new Map<number, number>();

  const results = lines.map((line): LineResult => {
    const baseTaxable = cfg.enabled && line.taxable;
    const taxable = baseTaxable && !exempt;
    const rates = baseTaxable ? (cfg.rates[line.taxClass] ?? []) : [];
    if (taxable) rates.forEach((r) => rateMeta.set(r.id, { label: r.label, rate: r.rate }));
    const exclude = (amount: number) =>
      inclusive && baseTaxable ? amount - sum(Object.values(calcInclusive(amount, rates, prec))) : amount;

    // The server splits a tax-inclusive line again from its price with tax (Orders::keep_shelf_prices).
    const fromGross = (ex: number, taxes: Record<number, number>): [number, Record<number, number>] => {
      const gross = phpRound(ex + sum(Object.values(taxes)), dp);
      const split = calcInclusive(gross, rates, prec);
      for (const id in split) split[id] = roundTax(split[id]);
      return [gross - sum(Object.values(split)), split];
    };

    const linePrice = line.price * line.qty;
    let subtotalEx = exclude(linePrice);
    const afterCoupon = Math.max(0, subtotalEx - (line.couponDiscount ? exclude(line.couponDiscount) : 0));
    let totalEx = Math.max(0, afterCoupon - (line.discount ? exclude(line.discount) : 0));

    let taxes = taxable ? calcExclusive(totalEx, rates, prec) : {};
    let subtotalTaxes = taxable ? calcExclusive(subtotalEx, rates, prec) : {};
    if (inclusive && taxable) {
      [subtotalEx, subtotalTaxes] = fromGross(subtotalEx, subtotalTaxes);
      [totalEx, taxes] = fromGross(totalEx, taxes);
    }
    for (const [idStr, amount] of Object.entries(taxes)) {
      const id = Number(idStr);
      cartTaxes.set(id, (cartTaxes.get(id) ?? 0) + roundTax(amount));
      cartNets.set(id, (cartNets.get(id) ?? 0) + roundItem(totalEx));
    }

    const lineTax = sum(Object.values(taxes).map(roundTax));
    const lineSubtotalTax = sum(Object.values(subtotalTaxes).map(roundTax));
    return {
      subtotalEx,
      totalEx,
      taxes,
      display: phpRound(inclusive && taxable ? roundItem(totalEx) + lineTax : totalEx, dp),
      displaySubtotal: phpRound(inclusive && taxable ? roundItem(subtotalEx) + lineSubtotalTax : inclusive && baseTaxable ? roundItem(subtotalEx) : linePrice, dp),
    };
  });

  const subtotal = sum(results.map((r) => roundItem(r.subtotalEx)));
  const lineTotalEx = sum(results.map((r) => roundItem(r.totalEx)));
  let cartTotal = lineTotalEx;
  // A delivery charge is taxed using WooCommerce's shipping_tax_class and shipping_rates (falling back to standard rates).
  let shipping: Totals['shipping'] = null;
  if (deliveryCharge > 0) {
    let ex = deliveryCharge;
    let tax = 0;
    if (cfg.enabled) {
      const shipClass = resolveShippingTaxClass(lines, cfg);
      const rates = cfg.shipping_rates ? (cfg.shipping_rates[shipClass] ?? []) : (cfg.rates[shipClass] ?? []);
      if (exempt) {
        if (inclusive) {
          ex = deliveryCharge - sum(Object.values(calcInclusive(deliveryCharge, rates, prec)));
          if (!cfg.round_at_subtotal) ex = phpRound(ex, dp);
        }
        shipping = { display: phpRound(ex, dp), tax: 0 };
      } else {
        rates.forEach((r) => rateMeta.set(r.id, { label: r.label, rate: r.rate }));
        const taxes = inclusive ? calcInclusive(deliveryCharge, rates, prec) : calcExclusive(deliveryCharge, rates, prec);
        for (const idStr in taxes) {
          const id = Number(idStr);
          const amount = roundTax(taxes[idStr]);
          taxes[idStr] = amount;
          tax += amount;
          cartTaxes.set(id, (cartTaxes.get(id) ?? 0) + amount);
        }
        if (inclusive) ex = cfg.round_at_subtotal ? deliveryCharge - tax : phpRound(deliveryCharge - tax, dp);
        for (const idStr in taxes) {
          const id = Number(idStr);
          cartNets.set(id, (cartNets.get(id) ?? 0) + ex);
        }
        shipping = { display: deliveryCharge, tax: phpRound(tax, dp, cfg.rounding_mode) };
      }
    } else {
      shipping = { display: deliveryCharge, tax: 0 };
    }
    cartTotal += ex;
  }
  const taxBreakdown: TaxBreakdownItem[] = [...cartTaxes.entries()]
    .map(([id, rawAmount]) => {
      const meta = rateMeta.get(id);
      const tax = phpRound(rawAmount, dp, cfg.rounding_mode);
      const net = phpRound(cartNets.get(id) ?? 0, dp, cfg.rounding_mode);
      return {
        id,
        label: meta?.label ?? '',
        rate: meta?.rate ?? 0,
        net,
        tax,
        gross: phpRound(net + tax, dp, cfg.rounding_mode),
      };
    })
    .filter((t) => t.tax !== 0 || t.rate === 0);
  const taxLines = taxBreakdown.map(({ id, label, tax }) => ({ id, label, amount: tax }));
  const cartTax = sum([...cartTaxes.values()]);
  const roundedTax = phpRound(cartTax, dp, cfg.rounding_mode);
  const total = phpRound(cartTotal + cartTax, dp, cfg.rounding_mode);
  const displaySubtotal = phpRound(sum(results.map((r) => r.displaySubtotal)), dp);
  const lineDisplayTotal = phpRound(total - (shipping?.display ?? 0), dp);

  return {
    lines: results,
    subtotal: phpRound(subtotal, dp),
    discount: phpRound(subtotal - lineTotalEx, dp),
    taxLines,
    taxBreakdown,
    tax: roundedTax,
    total,
    displaySubtotal,
    displayDiscount: phpRound(inclusive ? displaySubtotal - lineDisplayTotal : subtotal - lineTotalEx, dp),
    shipping,
  };
}

/**
 * Spread a whole-cart discount over lines in proportion to what each line costs after its own
 * discounts, in cents, with the rounding remainder on the largest line.
 */
export function distributeDiscount(amounts: number[], discount: number, decimals: number): number[] {
  const factor = 10 ** decimals;
  const cents = amounts.map((a) => phpRound(a * factor, 0));
  const base = sum(cents);
  const target = Math.min(phpRound(discount * factor, 0), base);
  if (base <= 0 || target <= 0) return amounts.map(() => 0);
  const shares = cents.map((c) => Math.floor((c * target) / base));
  let remainder = target - sum(shares);
  const order = cents.map((c, i) => [c, i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; remainder > 0; k = (k + 1) % order.length) {
    const i = order[k][1];
    if (shares[i] < cents[i]) {
      shares[i]++;
      remainder--;
    }
  }
  return shares.map((s) => s / factor);
}

/** Builds per-rate VAT/GST breakdown rows from receipt/order lines and tax totals. */
export function buildTaxBreakdown(
  lines: { total: number; total_tax?: number; tax_rate_id?: number; tax_label?: string; tax_rate?: number }[],
  taxes: { rate_id?: number; id?: number; label: string; amount: number; rate?: number; net?: number; gross?: number }[],
  pricesIncludeTax: boolean,
  dp = 2,
): TaxBreakdownRow[] {
  if (!taxes.length) return [];
  if (taxes.every((t) => t.net !== undefined && t.gross !== undefined)) {
    return taxes.map((t) => ({
      rate_id: t.rate_id ?? t.id ?? 0,
      label: t.label,
      rate: t.rate ?? 0,
      net: phpRound(t.net!, dp),
      tax: phpRound(t.amount, dp),
      gross: phpRound(t.gross!, dp),
    }));
  }
  const lineSum = sum(lines.map((l) => l.total));
  if (taxes.length === 1) {
    const t = taxes[0];
    const tax = phpRound(t.amount, dp);
    const gross = pricesIncludeTax ? phpRound(lineSum, dp) : phpRound(lineSum + tax, dp);
    const net = pricesIncludeTax ? phpRound(gross - tax, dp) : phpRound(lineSum, dp);
    const rate = t.rate ?? (net > 0 ? phpRound((tax / net) * 100, 2) : 0);
    return [{ rate_id: t.rate_id ?? t.id ?? 0, label: t.label, rate, net, tax, gross }];
  }
  const totalTax = sum(taxes.map((t) => t.amount));
  const totalNet = pricesIncludeTax ? lineSum - totalTax : lineSum;
  return taxes.map((t) => {
    const tax = phpRound(t.amount, dp);
    const net =
      t.rate && t.rate > 0
        ? phpRound(tax / (t.rate / 100), dp)
        : totalTax > 0
          ? phpRound(totalNet * (t.amount / totalTax), dp)
          : 0;
    const rate = t.rate ?? (net > 0 ? phpRound((tax / net) * 100, 2) : 0);
    return {
      rate_id: t.rate_id ?? t.id ?? 0,
      label: t.label,
      rate,
      net,
      tax,
      gross: phpRound(net + tax, dp),
    };
  });
}
