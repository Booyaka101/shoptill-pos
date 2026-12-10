/** ESC/POS byte stream: the receipt a thermal printer actually receives. */
import { afterEach, describe, expect, it } from 'vitest';
import type { Bootstrap } from '../../src/api';
import type { Receipt } from '../../src/db';
import { encodeText, escposReceipt } from '../../src/escpos';
import { setCurrency } from '../../src/money';
import { boot } from '../../src/state';
import { shopDateTime } from '../../src/time';

const base: Receipt = {
  client_id: 'c1',
  number: '1042',
  date: new Date('2026-10-07T14:32:00').getTime(),
  lines: [
    { name: 'Flat white', qty: 2, unit: 4.95, total: 9.9, discount: 0, sku: 'A-101', meta: '' },
    { name: 'Croissant', qty: 1, unit: 3.5, total: 3.5, discount: 0.5, sku: 'B-9', meta: 'butter' },
  ],
  subtotal: 13.9,
  discount: 0.5,
  coupons: [],
  taxes: [{ label: 'VAT', amount: 1.9 }],
  tax: 1.9,
  total: 13.4,
  prices_include_tax: false,
  payments: [{ method: 'cash', label: 'Cash', amount: 13.4, tendered: 20, change: 6.6 }],
  customer: '',
  email: '',
  note: 'Handle with care',
  register: 'Front',
  cashier: 'Casey',
  refunded: 0,
};

const asText = (bytes: number[]) => String.fromCharCode(...bytes.filter((b) => b >= 32 || b === 10));

afterEach(() => {
  boot.value = null;
  setCurrency({ code: 'USD', symbol: '$', position: 'left', decimals: 2, decimal_separator: '.', thousand_separator: ',' });
});

describe('encodeText', () => {
  it('passes ASCII through and transliterates the accents a receipt meets', () => {
    expect(encodeText('cafe')).toEqual([99, 97, 102, 101]);
    expect(asText(encodeText('café − 12,50'))).toBe('cafe - 12,50');
    expect(asText(encodeText('Rêsumé → done'))).toBe('Resume -> done');
  });

  it('strips ASCII control characters except newline, encodes degree as 0xf8, and NFC-normalizes', () => {
    expect(encodeText('Hi\x1b@\x1dV\x07\nOk\x7f')).toEqual([72, 105, 64, 86, 10, 79, 107]);
    expect(encodeText('20°C')).toEqual([50, 48, 0xf8, 67]);
    expect(asText(encodeText('cafe\u0301'))).toBe('cafe');
  });

  it('turns the unmappable into a printing question mark, not mojibake', () => {
    expect(encodeText('中')[0]).toBe(0x3f);
  });
});

describe('escposReceipt', () => {
  const bytes = escposReceipt(base, { name: "Sam's Coffee", address: ['12 Long Street', 'Cape Town'], footer: 'Thanks!' });
  const text = asText(bytes);

  it('starts by resetting the printer and ends by feeding and cutting', () => {
    expect(bytes.slice(0, 2)).toEqual([0x1b, 0x40]); // ESC @
    const tail = bytes.slice(-8);
    expect(tail).toContain(0x56); // GS V cut
    expect(tail).toContain(3); // three-line feed
  });

  it('carries the shop, the order, the lines and the money', () => {
    expect(text).toContain("SAM'S COFFEE");
    expect(text).toContain('12 Long Street');
    expect(text).toContain('Order 1042');
    expect(text).toContain('Front - Casey');
    expect(text).toContain('2 x Flat white');
    expect(text).toContain('9.90');
    expect(text).toContain('TOTAL');
    expect(text).toContain('13.40');
    expect(text).toContain('tendered');
    expect(text).toContain('change');
    expect(text).toContain('6.60');
    expect(text).toContain('VAT');
  });

  it('wraps the meta under its line and keeps the note', () => {
    expect(text).toContain('butter');
    expect(text).toContain('Handle with care');
  });

  it('marks a copy and a gift receipt', () => {
    expect(asText(escposReceipt({ ...base, copy: true }, { name: 'X' }))).toContain('COPY');
    const gift = escposReceipt({ ...base, gift: true }, { name: 'X' });
    const giftText = asText(gift);
    expect(giftText).toContain('GIFT RECEIPT');
    expect(giftText).not.toContain('TOTAL');
  });

  it('prints fee breakdowns but leaves them off gift receipts', () => {
    const receipt = { ...base, fees: [{ label: 'Tip', amount: 2.5 }] };
    expect(asText(escposReceipt(receipt, { name: 'X' }))).toMatch(/Tip\s+\$2\.50/);
    expect(asText(escposReceipt({ ...receipt, gift: true }, { name: 'X' }))).not.toContain('Tip');
  });

  it('uses 32 columns for 58mm paper and measures encoded byte lengths in columns and wrapping', () => {
    boot.value = { store: { width: '58' }, timezone: 'UTC' } as unknown as Bootstrap;
    const wideEuro: Receipt = {
      ...base,
      lines: [{ name: '€€€€€€€€€€€€€€€€€€', qty: 1, unit: 5, total: 5, discount: 0, sku: '', meta: '' }],
      note: '€€€€€ €€€€€ €€€€€',
    };
    const out = asText(escposReceipt(wideEuro, { name: 'Shop' }));
    expect(out).toContain('-'.repeat(32));
    expect(out).not.toContain('-'.repeat(42));
    for (const line of out.split('\n').filter((l) => l.includes('EUR') || l.includes('Note:'))) {
      expect(line.length).toBeLessThanOrEqual(32);
    }
  });

  it('formats the receipt timestamp with shopDateTime and scales thresholds to 3-decimal currencies', () => {
    boot.value = { store: { width: '80' }, timezone: 'Pacific/Auckland' } as unknown as Bootstrap;
    setCurrency({ code: 'KWD', symbol: 'KD', position: 'left_space', decimals: 3, decimal_separator: '.', thousand_separator: ',' });
    const kwd: Receipt = {
      ...base,
      lines: [{ name: 'Tea', qty: 1, unit: 1.0, total: 0.996, discount: 0.004, sku: '', meta: '' }],
      subtotal: 1.0,
      discount: 0.004,
      total: 0.996,
      payments: [{ method: 'cash', label: 'Cash', amount: 0.996, tendered: 1.0, change: 0.004 }],
    };
    const out = asText(escposReceipt(kwd, { name: 'Shop' }));
    expect(out).toContain(shopDateTime(kwd.date / 1000));
    expect(out).toContain('less discount');
    expect(out).toContain('KD 0.004');
  });
});
