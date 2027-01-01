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

  it('marks a copy and a gift receipt, redacting customer, fulfilment, and fiscal blocks on gift receipts', () => {
    const fiscal = {
      doc_number: 'INV-2026-000042',
      entry_hash: 'abcdef0123456789fedcba9876543210',
      copy_number: 2,
    };
    const fullCopy = escposReceipt(
      {
        ...base,
        copy: true,
        customer: 'Alice Buyer',
        fulfil: { how: 'deliver', to: ['12 High St'] },
        fiscal,
      },
      { name: 'X' },
    );
    const fullCopyText = asText(fullCopy);
    expect(fullCopyText).toContain('** COPY #2 **');
    expect(fullCopyText).toContain('Alice Buyer');
    expect(fullCopyText).toContain('TO DELIVER');
    expect(fullCopyText).toContain('Fiscal doc');
    expect(fullCopyText).toContain('INV-2026-000042');
    expect(fullCopyText).toContain('Hash');
    expect(fullCopyText).toContain('abcdef0123456789');
    const hasQrPrefix = (buf: number[]) => buf.some((_, i) => buf[i] === 0x1d && buf[i + 1] === 0x28 && buf[i + 2] === 0x6b);
    expect(hasQrPrefix(fullCopy)).toBe(true);

    const gift = escposReceipt(
      {
        ...base,
        gift: true,
        copy: true,
        customer: 'Alice Buyer',
        fulfil: { how: 'deliver', to: ['12 High St'] },
        fiscal,
      },
      { name: 'X' },
    );
    const giftText = asText(gift);
    expect(giftText).toContain('** GIFT RECEIPT **');
    expect(giftText).not.toContain('TOTAL');
    expect(giftText).not.toContain('COPY #2');
    expect(giftText).not.toContain('Alice Buyer');
    expect(giftText).not.toContain('TO DELIVER');
    expect(giftText).not.toContain('12 High St');
    expect(giftText).not.toContain('Fiscal doc');
    expect(giftText).not.toContain('INV-2026-000042');
    expect(giftText).not.toContain('Hash');
    expect(giftText).not.toContain('abcdef0123456789');
    expect(hasQrPrefix(gift)).toBe(false);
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

  it('uses width/2 columns for size(2, 1) TOTAL and falls back to size(1, 2) when too wide', () => {
    const out80 = escposReceipt(base, { name: 'Shop', width: '80' });
    const seq2x1 = [0x1d, 0x21, 0x10]; // size(2, 1)
    const idx = out80.findIndex((_, i) => out80[i] === seq2x1[0] && out80[i + 1] === seq2x1[1] && out80[i + 2] === seq2x1[2]);
    expect(idx).toBeGreaterThan(-1);
    const afterSize = out80.slice(idx + 3);
    const nl = afterSize.indexOf(0x0a);
    // 80mm width is 42, so size(2, 1) TOTAL line must fit within Math.floor(42 / 2) = 21 bytes.
    expect(nl).toBe(21);
    expect(asText(afterSize.slice(0, nl))).toMatch(/^TOTAL\s+\$13\.40$/);

    // 58mm with high-nominal IDR exceeds 16 columns in 2x1 -> falls back to size(1, 2) [0x1d, 0x21, 0x01] at 32 bytes.
    setCurrency({ code: 'IDR', symbol: 'Rp', position: 'left', decimals: 0, decimal_separator: ',', thousand_separator: '.' });
    const bigIdr: Receipt = {
      ...base,
      lines: [{ name: 'Item', qty: 1, unit: 50_000_000, total: 50_000_000, discount: 0, sku: '', meta: '' }],
      subtotal: 50_000_000,
      total: 50_000_000,
      payments: [{ method: 'cash', label: 'Cash', amount: 50_000_000 }],
    };
    const out58 = escposReceipt(bigIdr, { name: 'Shop', width: '58' });
    const seq1x2 = [0x1d, 0x21, 0x01]; // size(1, 2)
    const idx1x2 = out58.findIndex((_, i) => out58[i] === seq1x2[0] && out58[i + 1] === seq1x2[1] && out58[i + 2] === seq1x2[2]);
    expect(idx1x2).toBeGreaterThan(-1);
    const totalLine = out58.slice(idx1x2 + 3, out58.indexOf(0x0a, idx1x2 + 3));
    expect(totalLine).toHaveLength(32);
  });

  it('substitutes ISO currency codes for JPY/INR and transliterates extended Latin text', () => {
    setCurrency({ code: 'JPY', symbol: '¥', position: 'left', decimals: 0, decimal_separator: '.', thousand_separator: ',' });
    expect(asText(encodeText('¥1,500'))).toBe('JPY 1,500');

    setCurrency({ code: 'INR', symbol: '₹', position: 'left', decimals: 2, decimal_separator: '.', thousand_separator: ',' });
    expect(asText(encodeText('₹1,00,000.00'))).toBe('INR 1,00,000.00');

    expect(asText(encodeText('Łódź İncir ğüşöç čř'))).toBe('Lodz Incir gusoc cr');
  });

  it('prints tax_number, header, phone, SKU, payment reference, taxExempt, and refunded amount', () => {
    const receipt: Receipt = {
      ...base,
      refunded: 4.5,
      taxExempt: true,
      payments: [{ method: 'card', label: 'Card', amount: 13.4, reference: 'AUTH-991' }],
    };
    const out = asText(
      escposReceipt(receipt, {
        name: 'Shop',
        phone: '+44 20 7946 0000',
        header: 'VAT Registered Entity Ltd',
        tax_number: 'GB123456789',
        show_sku: true,
      }),
    );
    expect(out).toContain('+44 20 7946 0000');
    expect(out).toContain('VAT Registered Entity Ltd');
    expect(out).toContain('Tax no. GB123456789');
    expect(out).toContain('A-101');
    expect(out).toContain('Tax exempt');
    expect(out).toContain('Ref: AUTH-991');
    expect(out).toMatch(/Refunded\s+-\$4\.50/);
  });
});
