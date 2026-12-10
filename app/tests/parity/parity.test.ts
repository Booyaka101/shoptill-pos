// Creates real orders on a dev store and checks the till's offline totals match WooCommerce to the cent.
// SHOPTILL_URL=http://localhost:8088 SHOPTILL_TOKEN=<basic token> npx vitest run tests/parity
import { describe, expect, it } from 'vitest';
import { calculate, type TaxConfig } from '../../src/totals';
import { wp } from '../wp';

const url = process.env.SHOPTILL_URL;
// Carts carry manual discounts and price changes, which are staff work now;
// parity checks the maths, so it sells as whoever is allowed to make them.
const token = process.env.SHOPTILL_ADMIN_TOKEN ?? process.env.SHOPTILL_TOKEN;
const canPrice = Boolean(process.env.SHOPTILL_ADMIN_TOKEN);
const carts = Number(process.env.PARITY_CARTS ?? 40);

async function api(path: string, body?: unknown) {
  const res = await fetch(`${url}/wp-json/shoptill/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Basic ${token}`, 'Content-Type': 'application/json', Connection: 'close' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${path}: ${json.message}`);
  return json;
}

// Small deterministic PRNG so a failing cart can be replayed.
function rng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
}

/** Temporarily overrides WordPress options for a parity batch and restores them afterwards. */
async function withShopOptions(overrides: Record<string, string | number>, fn: () => Promise<void>) {
  const keys = Object.keys(overrides);
  const previous = JSON.parse(
    wp(
      'eval',
      `echo wp_json_encode(array_combine(${JSON.stringify(keys)}, array_map('get_option', ${JSON.stringify(keys)})));`,
    ).toString(),
  ) as Record<string, unknown>;
  try {
    const sets = Object.entries(overrides)
      .map(([k, v]) => `update_option(${JSON.stringify(k)}, ${JSON.stringify(String(v))});`)
      .join(' ');
    wp('eval', sets);
    await fn();
  } finally {
    const restores = Object.entries(previous)
      .map(([k, v]) => (v === false ? `delete_option(${JSON.stringify(k)});` : `update_option(${JSON.stringify(k)}, ${JSON.stringify(v)});`))
      .join(' ');
    wp('eval', restores);
  }
}

async function runParityBatch(opts: {
  count: number;
  seed: number;
  withCoupons?: boolean;
  withDelivery?: boolean;
  customOnly?: boolean;
}) {
  const boot = await api('bootstrap');
  const tax: TaxConfig = boot.tax;
  const dp = tax.price_decimals;
  const factor = 10 ** dp;
  const minPay = 1 / factor;
  const tol = dp >= 3 ? 0.0005 : 0.001;
  const roundAmt = (n: number) => Math.round(n * factor) / factor;

  const { products } = await api('products?per_page=250');
  // A product sold individually can't take a random quantity, so it stays out of random carts.
  const sellable = products.filter((p: any) => p.type !== 'variable' && p.price !== null && !p.sold_individually);
  const classes = Object.keys(tax.classes);
  const rand = rng(opts.seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const to = { first_name: 'Ana', last_name: 'Ruiz', address_1: '9 Rue Neuve', city: 'Lyon', postcode: '69001', country: 'FR' };
  const mismatches: string[] = [];
  let compared = 0;
  let withCoupons = 0;

  for (let n = 0; n < opts.count; n++) {
    const lines: any[] = [];
    const lineCount = 1 + Math.floor(rand() * 4);
    const scale = dp === 0 ? 100 : 1;
    for (let i = 0; i < lineCount; i++) {
      const qty = 1 + Math.floor(rand() * 3);
      if (opts.customOnly || rand() < 0.2) {
        const price = roundAmt(Math.max(1 * scale, rand() * 20 * scale));
        const discount = !opts.withDelivery && rand() < 0.3 ? Math.min(roundAmt(price * qty * 0.5), roundAmt(rand() * 3 * scale)) : 0;
        lines.push({
          name: 'Custom',
          price,
          qty,
          tax_class: pick(classes),
          discount,
          _taxable: true,
        });
      } else {
        const p = pick(sellable) as any;
        const price = dp !== 2 || rand() < 0.1 ? roundAmt(Math.max(1 * scale, rand() * 50 * scale)) : undefined;
        const effectivePrice = price ?? p.price;
        const discount = !opts.withDelivery && rand() < 0.3 ? Math.min(roundAmt(effectivePrice * qty * 0.5), roundAmt(rand() * 3 * scale)) : 0;
        lines.push({ product_id: p.id, qty, price, discount, _p: p });
      }
    }
    const coupons = opts.withCoupons && rand() < 0.3 ? [pick(['TENOFF', 'FIVEOFF', 'CUP2'])] : [];
    const wire = lines.map(({ _p, _taxable, ...rest }) => rest);

    let couponDiscounts = lines.map(() => 0);
    if (coupons.length) {
      try {
        const preview = await api('orders/preview', { lines: wire, coupons });
        couponDiscounts = preview.lines.map((l: any) => l.coupon_discount);
      } catch {
        continue; // Coupon not valid for this cart (e.g. CUP2 without a cup); nothing to compare.
      }
    }

    const charge = opts.withDelivery ? roundAmt(Math.max(minPay, rand() * 6)) : 0;
    const local = calculate(
      lines.map((l, i) => ({
        price: l.price ?? l._p.price,
        qty: l.qty,
        taxable: l._p ? l._p.tax_status === 'taxable' : true,
        taxClass: l._p ? l._p.tax_class : l.tax_class,
        discount: l.discount,
        couponDiscount: couponDiscounts[i],
      })),
      tax,
      charge,
    );

    const order = await api('orders', {
      client_id: `parity-${Date.now()}-${opts.seed}-${n}`,
      register_id: boot.registers[0].id,
      lines: wire,
      coupons,
      ...(opts.withDelivery ? { fulfil: 'deliver', ship_to: to, delivery_charge: charge } : {}),
      payments: [{ method: 'cash', amount: Math.max(local.total, minPay) }],
      expected_total: local.total,
    });

    compared++;
    if (coupons.length) withCoupons++;
    const checks: [string, number, number][] = [
      ['total', local.total, order.total],
      ['tax', local.tax, order.total_tax],
      ['subtotal', local.subtotal, order.subtotal],
      ['discount', local.discount, order.discount_total],
    ];
    if (opts.withDelivery && order.shipping_total <= 0) {
      mismatches.push(`cart ${n}: no shipping on the order`);
    }
    if (!opts.withDelivery && tax.enabled && tax.prices_include_tax) {
      // With tax in the price, the customer pays what's on the shelf less the discounts, to the currency unit.
      const shelf =
        lines.reduce((s, l, i) => s + Math.max(0, Math.round(((l.price ?? l._p.price) * l.qty - couponDiscounts[i] - l.discount) * factor)), 0) / factor;
      checks.push(['shelf', shelf, order.total]);
    }
    for (const [name, mine, theirs] of checks) {
      if (Math.abs(mine - theirs) > tol) {
        mismatches.push(`cart ${n} ${name}: till ${mine} vs woo ${theirs} :: ${JSON.stringify({ wire, coupons, charge })}`);
      }
    }
  }

  return { compared, withCoupons, mismatches, tax, currency: boot.currency };
}

describe.skipIf(!url || !token)('totals parity with WooCommerce', () => {
  it(`matches ${carts} random carts`, { timeout: 600_000 }, async () => {
    const { compared, withCoupons, mismatches } = await runParityBatch({
      count: carts,
      seed: Number(process.env.PARITY_SEED ?? 7),
      withCoupons: true,
      customOnly: !canPrice,
    });
    console.log(`compared ${compared} carts, ${withCoupons} with coupons`);
    expect(compared).toBeGreaterThan(carts * 0.7);
    expect(mismatches).toEqual([]);
  });

  it('matches delivery charges, with their tax', { timeout: 300_000 }, async () => {
    const { mismatches } = await runParityBatch({
      count: 15,
      seed: Number(process.env.PARITY_SEED ?? 17),
      withDelivery: true,
      customOnly: !canPrice,
    });
    console.log('compared 15 carts with delivery charges');
    expect(mismatches).toEqual([]);
  });

  it.each(['inherit', 'zero-rate'] as const)('matches delivery charges under shipping_tax_class=%s', { timeout: 300_000 }, async (shippingTaxClass) => {
    await withShopOptions({ woocommerce_shipping_tax_class: shippingTaxClass }, async () => {
      const { mismatches, tax } = await runParityBatch({
        count: 8,
        seed: shippingTaxClass === 'inherit' ? 53 : 59,
        withDelivery: true,
        customOnly: !canPrice,
      });
      expect(tax.shipping_tax_class).toBe(shippingTaxClass);
      expect(mismatches).toEqual([]);
    });
  });

  it.each(['no', 'yes'] as const)('matches round_at_subtotal=%s across standard carts', { timeout: 300_000 }, async (roundAtSubtotal) => {
    await withShopOptions({ woocommerce_tax_round_at_subtotal: roundAtSubtotal }, async () => {
      const { mismatches, tax } = await runParityBatch({
        count: 12,
        seed: roundAtSubtotal === 'yes' ? 31 : 37,
        withCoupons: true,
        customOnly: !canPrice,
      });
      expect(tax.round_at_subtotal).toBe(roundAtSubtotal === 'yes');
      expect(mismatches).toEqual([]);
    });
  });

  it.each([
    { currency: 'JPY', decimals: 0, roundAtSubtotal: 'no' },
    { currency: 'JPY', decimals: 0, roundAtSubtotal: 'yes' },
    { currency: 'KWD', decimals: 3, roundAtSubtotal: 'no' },
    { currency: 'KWD', decimals: 3, roundAtSubtotal: 'yes' },
  ])('matches $currency ($decimals decimals) with round_at_subtotal=$roundAtSubtotal', { timeout: 300_000 }, async ({ currency, decimals, roundAtSubtotal }) => {
    await withShopOptions(
      {
        woocommerce_currency: currency,
        woocommerce_price_num_decimals: String(decimals),
        woocommerce_tax_round_at_subtotal: roundAtSubtotal,
      },
      async () => {
        const { mismatches, currency: bootCurrency, tax } = await runParityBatch({
          count: 10,
          seed: decimals * 100 + (roundAtSubtotal === 'yes' ? 11 : 5),
          withCoupons: false,
          customOnly: !canPrice,
        });
        expect(bootCurrency.code).toBe(currency);
        expect(bootCurrency.decimals).toBe(decimals);
        expect(tax.round_at_subtotal).toBe(roundAtSubtotal === 'yes');
        expect(mismatches).toEqual([]);
      },
    );
  });
});
