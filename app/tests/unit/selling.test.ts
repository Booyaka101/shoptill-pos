import { beforeEach, describe, expect, it } from 'vitest';
import type { Bootstrap, Product } from '../../src/api';
import { emptyCart } from '../../src/cart';
import type { QueuedOrder } from '../../src/db';
import { available, canSell, room, sell, sellCode } from '../../src/selling';
import { boot, cart, products, queue, toast } from '../../src/state';

const milk: Product = {
  id: 7,
  parent_id: 0,
  type: 'simple',
  name: 'Milk',
  sku: 'MILK',
  gtin: '9300000000007',
  price: 3,
  regular_price: 3,
  on_sale: false,
  tax_status: 'none',
  tax_class: '',
  manage_stock: true,
  stock_quantity: 3,
  stock_status: 'instock',
  sold_individually: false,
  image: null,
  category_ids: [],
};

const queued = (qty: number) => ({ client_id: `q${qty}`, status: 'pending', payload: { lines: [{ product_id: milk.id, qty }] } }) as unknown as QueuedOrder;
const inCart = () => cart.value.lines.reduce((n, l) => n + l.qty, 0);

beforeEach(() => {
  boot.value = { allow_oversell: false } as Bootstrap;
  products.value = new Map([[milk.id, milk]]);
  queue.value = [];
  cart.value = emptyCart();
  toast.value = null;
});

describe('selling against stock', () => {
  it('counts sales still waiting to sync against the stock left', () => {
    queue.value = [queued(1), queued(1)];
    expect(available(milk)).toBe(1);
    sell(milk);
    sell(milk);
    expect(inCart()).toBe(1);
    expect(toast.value?.text).toBe('No more Milk in stock.');
  });

  it('lets the shop oversell when it allows it', () => {
    boot.value = { allow_oversell: true } as Bootstrap;
    queue.value = [queued(3)];
    sell(milk);
    expect(inCart()).toBe(1);
  });

  it('counts variations that sell from one shared stock together', () => {
    const small = { ...milk, id: 8, type: 'variation' as const, parent_id: 6, stock_id: 6, gtin: '' };
    const large = { ...small, id: 9 };
    products.value = new Map([
      [small.id, small],
      [large.id, large],
    ]);
    queue.value = [{ client_id: 'q', status: 'pending', payload: { lines: [{ product_id: small.id, qty: 1 }] } } as unknown as QueuedOrder];
    sell(small);
    sell(large);
    sell(large);
    expect(inCart()).toBe(2);
    expect(toast.value?.text).toBe('No more Milk in stock.');
  });

  it('caps one line at the stock the rest of the cart leaves', () => {
    sell(milk);
    cart.value = { ...cart.value, lines: [...cart.value.lines, { ...cart.value.lines[0], key: 'other', discount: 1 }] };
    expect(room(milk, cart.value.lines, 'other')).toBe(2);
    queue.value = [queued(2)];
    expect(room(milk, cart.value.lines, 'other')).toBe(0);
  });

  it('keeps selling a product the shop takes backorders for', () => {
    queue.value = [queued(3)];
    sell({ ...milk, backorders: true });
    expect(inCart()).toBe(1);
    expect(canSell({ ...milk, stock_quantity: 0, stock_status: 'onbackorder' })).toBe(true);
    expect(canSell({ ...milk, stock_quantity: 0, stock_status: 'outofstock' })).toBe(false);
  });

  it('sells a sold-individually product once per sale', () => {
    const one = { ...milk, sold_individually: true };
    sell(one);
    sell(one);
    expect(inCart()).toBe(1);
    expect(toast.value?.text).toBe('Milk is sold one at a time.');
    expect(room(one, cart.value.lines, cart.value.lines[0].key)).toBe(1);
  });

  it('refuses a product with no price', () => {
    sell({ ...milk, price: null });
    expect(inCart()).toBe(0);
  });

  it('sells by barcode and says when nothing matches', () => {
    expect(sellCode('9300000000007')).toBe(true);
    expect(sellCode('0000')).toBe(false);
    expect(inCart()).toBe(1);
    expect(toast.value?.kind).toBe('error');
  });

  it('matches a UPC-A scan to the same code stored as EAN-13, and back', () => {
    products.value = new Map([[milk.id, { ...milk, gtin: '0036000291452' }]]);
    expect(sellCode('036000291452')).toBe(true);
    products.value = new Map([[milk.id, { ...milk, gtin: '036000291452' }]]);
    expect(sellCode('0036000291452')).toBe(true);
    expect(inCart()).toBe(2);
  });

  it('uses parent name, enforces sold_individually, and checks stock room on prefix-29 weighed/priced scans', () => {
    const parent: Product = { ...milk, id: 20, type: 'variable', name: 'Cheddar Cheese', sku: '' };
    const wedge: Product = { ...milk, id: 21, type: 'variation', parent_id: 20, name: '250g wedge', sku: '12345', stock_quantity: 1, sold_individually: true };
    products.value = new Map([
      [parent.id, parent],
      [wedge.id, wedge],
    ]);
    expect(sellCode('2912345012507')).toBe(true);
    expect(cart.value.lines[0].name).toBe('Cheddar Cheese');
    expect(cart.value.lines[0].price).toBe(12.5);
    expect(cart.value.lines[0].scanCode).toBe('2912345012507');

    // Second scan blocked by sold_individually.
    expect(sellCode('2912345012507')).toBe(true);
    expect(cart.value.lines).toHaveLength(1);
    expect(toast.value?.text).toBe('250g wedge is sold one at a time.');

    // Out-of-stock prefix-29 scan blocked by room() check.
    cart.value = emptyCart();
    products.value = new Map([
      [parent.id, parent],
      [wedge.id, { ...wedge, sold_individually: false, stock_quantity: 0 }],
    ]);
    expect(sellCode('2912345012507')).toBe(true);
    expect(cart.value.lines).toHaveLength(0);
    expect(toast.value?.text).toBe('250g wedge is out of stock.');
  });
});
