// Verifies WooCommerce native Cost of Goods Sold (COGS) core support without WPFactory/SkyVerge,
// plus hybrid dual-backend precedence and synchronization.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { wp } from '../wp';

const url = process.env.SHOPTILL_URL;
const token = process.env.SHOPTILL_TOKEN;
const adminToken = process.env.SHOPTILL_ADMIN_TOKEN;

async function call(path: string, body?: unknown, as = token): Promise<{ status: number; json: any }> {
  const res = await fetch(`${url}/wp-json/shoptill/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Basic ${as}`, 'Content-Type': 'application/json', Connection: 'close' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

async function withMuPlugin(php: string, fn: () => Promise<void>) {
  const code = Buffer.from(`<?php ${php}`).toString('base64');
  wp('eval', `wp_mkdir_p(WPMU_PLUGIN_DIR); file_put_contents(WPMU_PLUGIN_DIR . '/shoptill-native-cogs-test.php', base64_decode('${code}'));`);
  try {
    await fn();
  } finally {
    wp('eval', `@unlink(WPMU_PLUGIN_DIR . '/shoptill-native-cogs-test.php');`);
  }
}

const now = () => Math.floor(Date.now() / 1000);
const clientId = () => `ncogs-${Math.random().toString(36).slice(2, 12)}`;

describe.skipIf(!url || !token || !adminToken)('WooCommerce native COGS core support', () => {
  let wpFactoryWasActive = false;
  let prevNativeOption = '';
  let register = '';
  let simpleId = 0;
  let stockedId = 0;
  let uncostedId = 0;
  let zeroCostId = 0;
  let variableId = 0;
  let varInheritId = 0;
  let varZeroId = 0;
  let varAddId = 0;
  const createdProductIds: number[] = [];

  const fetchProduct = async (id: number, as = adminToken!) => {
    const res = await call('products?per_page=500', undefined, as);
    expect(res.status).toBe(200);
    return res.json.products.find((p: any) => p.id === id);
  };

  beforeAll(async () => {
    try {
      wp('plugin', 'is-active', 'cost-of-goods-for-woocommerce');
      wpFactoryWasActive = true;
    } catch {
      wpFactoryWasActive = false;
    }
    prevNativeOption = wp('eval', `echo (string) get_option('woocommerce_feature_cost_of_goods_sold_enabled', '');`).toString().trim();

    if (wpFactoryWasActive) {
      wp('plugin', 'deactivate', 'cost-of-goods-for-woocommerce');
    }
    wp('option', 'update', 'woocommerce_feature_cost_of_goods_sold_enabled', 'yes');

    const boot = (await call('bootstrap', undefined, adminToken!)).json;
    register = boot.registers[0].id;

    const idsJson = wp(
      'eval',
      `
      $make_simple = function ($name, $sku, $price, $stock = null) {
        $p = new WC_Product_Simple();
        $p->set_name($name);
        $p->set_sku($sku);
        $p->set_regular_price($price);
        $p->set_status('publish');
        $p->set_tax_status('none');
        if (null !== $stock) {
          $p->set_manage_stock(true);
          $p->set_stock_quantity($stock);
        }
        return $p->save();
      };
      $simple = $make_simple('Native COGS Coffee', 'NCOGS-SIMPLE-' . time(), '5.00');
      $stocked = $make_simple('Native COGS Beans', 'NCOGS-STOCK-' . time(), '12.00', 20);
      $uncosted = $make_simple('Native COGS Voucher', 'NCOGS-UNCOST-' . time(), '10.00');
      $zero = $make_simple('Native COGS Sample', 'NCOGS-ZERO-' . time(), '4.00');

      $attr = new WC_Product_Attribute();
      $attr->set_name('Size');
      $attr->set_options(array('S', 'M', 'L'));
      $attr->set_visible(true);
      $attr->set_variation(true);

      $var_parent = new WC_Product_Variable();
      $var_parent->set_name('Native COGS Tee');
      $var_parent->set_sku('NCOGS-VAR-' . time());
      $var_parent->set_attributes(array($attr));
      $var_parent->set_status('publish');
      $var_parent->set_tax_status('none');
      $parent_id = $var_parent->save();

      $make_var = function ($size, $price) use ($parent_id) {
        $v = new WC_Product_Variation();
        $v->set_parent_id($parent_id);
        $v->set_sku('NCOGS-VAR-' . $size . '-' . time());
        $v->set_attributes(array('size' => $size));
        $v->set_regular_price($price);
        $v->set_status('publish');
        $v->set_tax_status('none');
        return $v->save();
      };
      $v_s = $make_var('S', '20.00');
      $v_m = $make_var('M', '20.00');
      $v_l = $make_var('L', '25.00');
      WC_Product_Variable::sync($parent_id);

      echo wp_json_encode(array(
        'simple' => $simple,
        'stocked' => $stocked,
        'uncosted' => $uncosted,
        'zero' => $zero,
        'parent' => $parent_id,
        'v_s' => $v_s,
        'v_m' => $v_m,
        'v_l' => $v_l,
      ));
      `,
    ).toString().trim();

    const ids = JSON.parse(idsJson);
    simpleId = ids.simple;
    stockedId = ids.stocked;
    uncostedId = ids.uncosted;
    zeroCostId = ids.zero;
    variableId = ids.parent;
    varInheritId = ids.v_s;
    varZeroId = ids.v_m;
    varAddId = ids.v_l;
    createdProductIds.push(varInheritId, varZeroId, varAddId, variableId, simpleId, stockedId, uncostedId, zeroCostId);
  }, 120_000);

  afterAll(() => {
    if (createdProductIds.length > 0) {
      wp(
        'eval',
        `foreach (array(${createdProductIds.join(',')}) as $pid) { wp_delete_post($pid, true); }`,
      );
    }
    if (prevNativeOption) {
      wp('option', 'update', 'woocommerce_feature_cost_of_goods_sold_enabled', prevNativeOption);
    } else {
      wp('option', 'delete', 'woocommerce_feature_cost_of_goods_sold_enabled');
    }
    if (wpFactoryWasActive) {
      wp('plugin', 'activate', 'cost-of-goods-for-woocommerce');
    }
  }, 120_000);

  it('detects native COGS toggle, enforces edit_products visibility, and ignores wpfcogs_is_user_allowed when WPFactory is inactive', async () => {
    wp('option', 'update', 'woocommerce_feature_cost_of_goods_sold_enabled', 'no');
    try {
      expect((await call('bootstrap', undefined, adminToken!)).json.cogs).toBe(false);
      expect('cost' in (await fetchProduct(simpleId, adminToken!))).toBe(false);
      const disabledEdit = await call(`products/${simpleId}`, { cost: '1.60' }, adminToken!);
      expect(disabledEdit.status).toBe(422);
      expect(disabledEdit.json.code).toBe('shoptill_cost');
    } finally {
      wp('option', 'update', 'woocommerce_feature_cost_of_goods_sold_enabled', 'yes');
    }

    expect((await call('bootstrap', undefined, adminToken!)).json.cogs).toBe(true);
    // Staff sees cost (null when unset); cashier never receives the cost field.
    const adminProd = await fetchProduct(simpleId, adminToken!);
    expect(adminProd.cost).toBeNull();
    const cashierProd = await fetchProduct(simpleId, token!);
    expect('cost' in cashierProd).toBe(false);

    // wpfcogs_is_user_allowed must not block native COGS when WPFactory itself is not active.
    await withMuPlugin(`if (!function_exists('wpfcogs_is_user_allowed')) { function wpfcogs_is_user_allowed() { return false; } }`, async () => {
      const seen = await fetchProduct(simpleId, adminToken!);
      expect('cost' in seen).toBe(true);
    });
  }, 120_000);

  it('reads, updates, zeroes, and clears native COGS without clobbering atomic stock updates', async () => {
    // Uncosted returns null, never 0.0 from get_cogs_total_value().
    expect((await fetchProduct(simpleId)).cost).toBeNull();

    // Update cost via till API -> persisted in WooCommerce native COGS.
    const setRes = await call(`products/${simpleId}`, { cost: '1.60' }, adminToken!);
    expect(setRes.status).toBe(200);
    expect(setRes.json.cost).toBe(1.6);
    expect(Number(wp('eval', `echo wc_get_product(${simpleId})->get_cogs_value();`).toString())).toBe(1.6);

    // Explicit 0 stays 0.0 (costed at zero), distinct from uncosted null.
    const zeroRes = await call(`products/${zeroCostId}`, { cost: '0' }, adminToken!);
    expect(zeroRes.status).toBe(200);
    expect(zeroRes.json.cost).toBe(0);
    expect(wp('eval', `echo get_post_meta(${zeroCostId}, '_cogs_total_value', true);`).toString().trim()).toBe('0');
    expect((await fetchProduct(zeroCostId)).cost).toBe(0);

    // Clearing an explicit 0 cost removes _cogs_total_value and returns null.
    expect((await call(`products/${zeroCostId}`, { cost: '' }, adminToken!)).json.cost).toBeNull();
    expect(wp('eval', `echo metadata_exists('post', ${zeroCostId}, '_cogs_total_value') ? 'YES' : 'NO';`).toString().trim()).toBe('NO');

    // Empty string clears native COGS back to null.
    const clearRes = await call(`products/${simpleId}`, { cost: '' }, adminToken!);
    expect(clearRes.status).toBe(200);
    expect(clearRes.json.cost).toBeNull();
    expect(wp('eval', `$v = wc_get_product(${simpleId})->get_cogs_value(); echo null === $v ? 'NULL' : (string) $v;`).toString().trim()).toBe('NULL');

    // Updating stock and cost in one request keeps the atomic stock adjustment intact.
    const combo = await call(`products/${stockedId}`, { stock: 17, stock_was: 20, cost: '4.25' }, adminToken!);
    expect(combo.status).toBe(200);
    expect(combo.json.stock_quantity).toBe(17);
    expect(combo.json.cost).toBe(4.25);
    const persisted = JSON.parse(
      wp('eval', `$p = wc_get_product(${stockedId}); echo wp_json_encode(array('stock' => $p->get_stock_quantity(), 'cost' => $p->get_cogs_value()));`).toString(),
    );
    expect(persisted).toEqual({ stock: 17, cost: 4.25 });
  }, 120_000);

  it('handles variation inheritance, explicit zero overrides, and additive COGS mode accurately', async () => {
    // Uncosted parent + uncosted variation -> null.
    expect((await fetchProduct(varInheritId)).cost).toBeNull();

    // Parent cost 10.00 (set in WooCommerce on the variable parent) -> uncosted variation inherits 10.00.
    wp('eval', `$p = wc_get_product(${variableId}); $p->set_cogs_value(10.0); $p->save();`);
    expect((await fetchProduct(variableId)).cost).toBe(10);
    expect((await fetchProduct(varInheritId)).cost).toBe(10);

    // Variation with explicit 0.00 (non-additive) overrides parent 10.00 with 0.
    const zeroOverride = await call(`products/${varZeroId}`, { cost: '0' }, adminToken!);
    expect(zeroOverride.status).toBe(200);
    expect(zeroOverride.json.cost).toBe(0);
    expect((await fetchProduct(varZeroId)).cost).toBe(0);
    expect(wp('eval', `$v = wc_get_product(${varZeroId})->get_cogs_value(); echo null === $v ? 'NULL' : (string) $v;`).toString().trim()).toBe('0');

    // Clearing variation cost restores parent inheritance.
    expect((await call(`products/${varZeroId}`, { cost: '' }, adminToken!)).json.cost).toBe(10);

    // Additive variation: parent (10.00) + variation (2.50) = 12.50.
    wp('eval', `$v = wc_get_product(${varAddId}); $v->set_cogs_value_is_additive(true); $v->set_cogs_value(2.5); $v->save();`);
    expect((await fetchProduct(varAddId)).cost).toBe(12.5);

    // Additive variation with unset own cost still inherits parent (10.00).
    wp('eval', `$v = wc_get_product(${varAddId}); $v->set_cogs_value(null); $v->save();`);
    expect((await fetchProduct(varAddId)).cost).toBe(10);

    // Additive variation with unset parent AND unset own cost returns null (uncosted).
    wp('eval', `$p = wc_get_product(${variableId}); $p->set_cogs_value(null); $p->save();`);
    expect((await fetchProduct(variableId)).cost).toBeNull();
    expect((await fetchProduct(varAddId)).cost).toBeNull();

    // Additive variation with unset parent and own cost 2.50 returns 2.50.
    wp('eval', `$v = wc_get_product(${varAddId}); $v->set_cogs_value(2.5); $v->save();`);
    expect((await fetchProduct(varAddId)).cost).toBe(2.5);
  }, 120_000);

  it('stamps multi-qty native COGS, reports profit to staff alone, preserves frozen costs across catalog edits and refunds, and handles sealed orders', async () => {
    // Worked example: $5.00 product, cost 1.60, sell qty 3 ($15.00 ex-tax).
    expect((await call(`products/${simpleId}`, { cost: '1.60' }, adminToken!)).json.cost).toBe(1.6);
    expect((await call(`products/${zeroCostId}`, { cost: '0' }, adminToken!)).json.cost).toBe(0);

    const readReport = async (as = adminToken!) => (await call(`reports/summary?register_id=${register}`, undefined, as)).json;
    const before = (await readReport()).totals;

    const saleRes = await call(
      'orders',
      {
        client_id: clientId(),
        register_id: register,
        lines: [{ product_id: simpleId, qty: 3, price: 5.0 }],
        payments: [{ method: 'cash', amount: 15.0 }],
        created_at: now(),
      },
      token!,
    );
    expect(saleRes.status).toBe(200);
    const orderId = saleRes.json.id as number;
    const itemId = saleRes.json.items[0].id as number;

    const stamped = JSON.parse(
      wp(
        'eval',
        `$o = wc_get_order(${orderId}); $i = $o->get_item(${itemId}); echo wp_json_encode(array('item_cogs' => $i->get_cogs_value(), 'order_cogs' => $o->get_cogs_total_value(), 'unit' => $i->get_meta('_shoptill_cogs_unit_cost')));`,
      ).toString(),
    );
    expect(stamped.item_cogs).toBeCloseTo(4.8, 2);
    expect(stamped.order_cogs).toBeCloseTo(4.8, 2);
    expect(Number(stamped.unit)).toBeCloseTo(1.6, 2);

    const afterSale = (await readReport()).totals;
    expect(afterSale.cost - before.cost).toBeCloseTo(4.8, 2);
    expect(afterSale.profit - before.profit).toBeCloseTo(10.2, 2);
    expect(afterSale.uncosted - before.uncosted).toBeCloseTo(0, 2);

    // Uncosted product goes to uncosted revenue and never inflates profit.
    const uncostedSale = await call(
      'orders',
      {
        client_id: clientId(),
        register_id: register,
        lines: [{ product_id: uncostedId, qty: 1, price: 10.0 }],
        payments: [{ method: 'cash', amount: 10.0 }],
        created_at: now(),
      },
      token!,
    );
    expect(uncostedSale.status).toBe(200);
    const afterUncosted = (await readReport()).totals;
    expect(afterUncosted.uncosted - afterSale.uncosted).toBeCloseTo(10.0, 2);
    expect(afterUncosted.profit - afterSale.profit).toBeCloseTo(0, 2);

    // Explicit 0-cost product counts as costed ($0 cost, $4 profit, $0 uncosted).
    const zeroSale = await call(
      'orders',
      {
        client_id: clientId(),
        register_id: register,
        lines: [{ product_id: zeroCostId, qty: 1, price: 4.0 }],
        payments: [{ method: 'cash', amount: 4.0 }],
        created_at: now(),
      },
      token!,
    );
    expect(zeroSale.status).toBe(200);
    const afterZero = (await readReport()).totals;
    expect(afterZero.cost - afterUncosted.cost).toBeCloseTo(0, 2);
    expect(afterZero.uncosted - afterUncosted.uncosted).toBeCloseTo(0, 2);
    expect(afterZero.profit - afterUncosted.profit).toBeCloseTo(4.0, 2);

    // Catalog cost later moves to 2.00; refunding 1 unit must use frozen 1.60 -> net cost drops to 3.20.
    expect((await call(`products/${simpleId}`, { cost: '2.00' }, adminToken!)).json.cost).toBe(2.0);
    const refRes = await call(
      `orders/${orderId}/refund`,
      {
        method: 'cash',
        register_id: register,
        lines: [{ item_id: itemId, qty: 1 }],
      },
      adminToken!,
    );
    expect(refRes.status).toBe(200);

    const postRefundCogs = Number(wp('eval', `echo wc_get_order(${orderId})->get_cogs_total_value();`).toString());
    expect(postRefundCogs).toBeCloseTo(3.2, 2);

    const afterRefund = (await readReport()).totals;
    expect(afterRefund.cost - afterZero.cost).toBeCloseTo(-1.6, 2);
    expect(afterRefund.cost - before.cost).toBeCloseTo(3.2, 2);

    // Cashier report omits cost, profit, uncosted, and per-product cost.
    const cashierReport = await readReport(token!);
    expect('cost' in cashierReport.totals || 'profit' in cashierReport.totals || 'uncosted' in cashierReport.totals).toBe(false);
    expect(cashierReport.by_product.every((p: any) => !('cost' in p))).toBe(true);

    // Late offline sale freezes staff's historical cost (4.40 x 2 = 8.80) even while catalog is 5.00.
    expect((await call(`products/${simpleId}`, { cost: '5.00' }, adminToken!)).json.cost).toBe(5.0);
    const offline = await call(
      'orders',
      {
        client_id: clientId(),
        register_id: register,
        created_at: now() - 3 * 24 * 3600,
        lines: [{ product_id: simpleId, qty: 2, price: 5.0, cost: 4.4 }],
        payments: [{ method: 'cash', amount: 10.0 }],
      },
      adminToken!,
    );
    expect(offline.status).toBe(200);
    const offlineCogs = JSON.parse(
      wp(
        'eval',
        `$o = wc_get_order(${offline.json.id}); $items = array_values($o->get_items()); echo wp_json_encode(array('item' => $items[0]->get_cogs_value(), 'order' => $o->get_cogs_total_value(), 'unit' => $items[0]->get_meta('_shoptill_cogs_unit_cost')));`,
      ).toString(),
    );
    expect(offlineCogs.item).toBeCloseTo(8.8, 2);
    expect(offlineCogs.order).toBeCloseTo(8.8, 2);
    expect(Number(offlineCogs.unit)).toBeCloseTo(4.4, 2);

    // Cashier claiming a forged offline cost is ignored; catalog cost (5.00 x 2 = 10.00) applies.
    const cashierForged = await call(
      'orders',
      {
        client_id: clientId(),
        register_id: register,
        created_at: now() - 3 * 24 * 3600,
        lines: [{ product_id: simpleId, qty: 2, price: 5.0, cost: 0.01 }],
        payments: [{ method: 'cash', amount: 10.0 }],
      },
      token!,
    );
    expect(cashierForged.status).toBe(200);
    expect(Number(wp('eval', `echo wc_get_order(${cashierForged.json.id})->get_cogs_total_value();`).toString())).toBeCloseTo(10.0, 2);

    // Calling Costs::stamp_items() on an already-sealed order runs inside Fiscal::run_internal_save().
    const resealed = wp(
      'eval',
      `$o = wc_get_order(${offline.json.id});
      foreach ($o->get_items() as $i) { $i->delete_meta_data('_shoptill_cogs_unit_cost'); $i->save(); }
      ShopTill\\Costs::stamp_items($o);
      $fresh = wc_get_order(${offline.json.id});
      echo $fresh->get_cogs_total_value();`,
    ).toString().trim();
    expect(Number(resealed)).toBeCloseTo(10.0, 2);
  }, 120_000);

  it('preserves WPFactory precedence and keeps native COGS in sync when both are enabled', async () => {
    if (!wpFactoryWasActive) return;
    wp('plugin', 'activate', 'cost-of-goods-for-woocommerce');
    try {
      wp('eval', `update_post_meta(${simpleId}, '_alg_wc_cog_cost', '1.10'); $p = wc_get_product(${simpleId}); $p->set_cogs_value(2.0); $p->save();`);
      // WPFactory takes precedence on read.
      expect((await fetchProduct(simpleId)).cost).toBe(1.1);

      // Updating cost via till writes both WPFactory meta and native COGS.
      const updated = await call(`products/${simpleId}`, { cost: '3.30' }, adminToken!);
      expect(updated.status).toBe(200);
      expect(updated.json.cost).toBe(3.3);
      const both = JSON.parse(
        wp('eval', `echo wp_json_encode(array('alg' => get_post_meta(${simpleId}, '_alg_wc_cog_cost', true), 'native' => wc_get_product(${simpleId})->get_cogs_value()));`).toString(),
      );
      expect(Number(both.alg)).toBeCloseTo(3.3, 2);
      expect(Number(both.native)).toBeCloseTo(3.3, 2);
    } finally {
      wp('plugin', 'deactivate', 'cost-of-goods-for-woocommerce');
    }
  }, 120_000);
});
