import { afterEach, describe, expect, it } from 'vitest';
import { escposReceipt, type ThermalReceipt, type ThermalStoreInfo } from '../../src/escpos';
import { setCurrency } from '../../src/money';
import { encodeQrMatrix, escposQr, qrToSvg } from '../../src/qr';
import { buildTaxBreakdown } from '../../src/totals';

const usd = { code: 'USD', symbol: '$', position: 'left' as const, thousand_separator: ',', decimal_separator: '.', decimals: 2 };

const store: ThermalStoreInfo = {
  name: 'ShopTill',
  address: ['1 Main St'],
  footer: 'Thank you',
  show_sku: false,
  width: '80',
};

const bytesToAscii = (bytes: number[]) =>
  bytes
    .filter((b) => b >= 0x20 && b < 0x7f)
    .map((b) => String.fromCharCode(b))
    .join('');

afterEach(() => {
  setCurrency(usd);
});

describe('encodeQrMatrix', () => {
  it('picks square dimensions matching ISO/IEC 18004 Versions 1 to 6 and renders finder patterns', () => {
    const v1 = encodeQrMatrix('INV-000001');
    expect(v1.length).toBe(21);
    expect(v1.every((row) => row.length === 21)).toBe(true);

    // Top-left 7x7 finder outer ring and inner 3x3 dark core + dark module at (size - 8, 8).
    expect(v1[0].slice(0, 7)).toEqual([true, true, true, true, true, true, true]);
    expect(v1[1].slice(0, 7)).toEqual([true, false, false, false, false, false, true]);
    expect(v1[3].slice(2, 5)).toEqual([true, true, true]);
    expect(v1[21 - 8][8]).toBe(true);

    const v2 = encodeQrMatrix('INV-2026-000001');
    expect(v2.length).toBe(25);

    // Larger fiscal verification URL scales cleanly up to larger versions (<= 41x41).
    const vLarger = encodeQrMatrix('https://shop.example/verify?doc=INV-2026-000123&hash=abcdef1234567890');
    expect(vLarger.length).toBeGreaterThan(25);
    expect(vLarger.length).toBeLessThanOrEqual(41);
  });

  it('throws RangeError when payload exceeds Version 6 capacity', () => {
    expect(() => encodeQrMatrix('x'.repeat(200))).toThrow(RangeError);
  });
});

describe('qrToSvg', () => {
  it('renders crisp SVG path markup with zero inline style attributes for strict CSP', () => {
    const svg = qrToSvg('INV-2026-000001|abc12345', 180, 'M');
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('width="180" height="180"');
    expect(svg).toContain('viewBox="0 0 29 29"');
    expect(svg).toContain('<rect width="29" height="29" fill="#ffffff"/>');
    expect(svg).toContain('<path d="M');
    expect(svg).not.toMatch(/\sstyle=/i);
  });
});

describe('escposQr GS ( k sequence', () => {
  it('emits Epson native GS ( k 165, 167, 169, 180, and 181 commands', () => {
    const payload = 'SHOPTILL-QR';
    const bytes = Array.from(escposQr(payload, 5, 'L'));
    // Function 165 (Model 2)
    expect(bytes.slice(0, 9)).toEqual([0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 50, 0]);
    // Function 167 (module size = 5)
    expect(bytes.slice(9, 17)).toEqual([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, 5]);
    // Function 169 (ECC L = 48)
    expect(bytes.slice(17, 25)).toEqual([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, 48]);
    // Function 180 (store data: len = payload.length + 3 = 14)
    expect(bytes.slice(25, 33)).toEqual([0x1d, 0x28, 0x6b, 14, 0, 0x31, 0x50, 0x30]);
    const payloadBytes = Array.from(new TextEncoder().encode(payload));
    expect(bytes.slice(33, 33 + payloadBytes.length)).toEqual(payloadBytes);
    // Function 181 (print symbol)
    expect(bytes.slice(-8)).toEqual([0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30]);
  });
});

describe('escposReceipt fiscal breakdown, copy number, hash, and QR output', () => {
  it('prints VAT breakdown table, COPY #N, fiscal doc/hash, and GS ( k QR block', () => {
    setCurrency(usd);
    const fullHash = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const receipt: ThermalReceipt = {
      client_id: 'fisc-1',
      number: '501',
      date: 1_700_000_000_000,
      lines: [{ name: 'Filter coffee', qty: 1, unit: 10, total: 10, discount: 0, sku: 'CF-1', meta: '' }],
      subtotal: 10,
      discount: 0,
      coupons: [],
      taxes: [{ label: 'VAT', amount: 1.67 }],
      tax: 1.67,
      total: 10,
      prices_include_tax: true,
      payments: [{ method: 'cash', label: 'Cash', amount: 10 }],
      customer: '',
      email: '',
      note: '',
      register: 'Main',
      cashier: 'Sam',
      refunded: 0,
      copy: true,
      copyNumber: 2,
      fiscalNumber: 'INV-2026-000042',
      fiscalHash: fullHash,
      fiscalQr: 'https://shop.test/verify/INV-2026-000042',
      taxBreakdown: [{ rate_id: 1, label: 'VAT', rate: 20, net: 8.33, tax: 1.67, gross: 10 }],
    };

    const bytes = escposReceipt(receipt, store);
    const text = bytesToAscii(bytes);
    expect(text).toContain('Tax rate');
    expect(text).toContain('VAT (20%)');
    expect(text).toContain('$8.33 / $1.67 / $10.00');
    expect(text).toContain('** COPY #2 **');
    expect(text).toContain('Fiscal doc');
    expect(text).toContain('INV-2026-000042');
    expect(text).toContain(fullHash.slice(0, 16));
    expect(text).not.toContain(fullHash);
    // Contains native GS ( k sequence for receipt.fiscalQr
    expect(bytes).toEqual(expect.arrayContaining([0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 50, 0]));
    expect(text).toContain('https://shop.test/verify/INV-2026-000042');
  });

  it('builds single-rate and multi-rate VAT breakdown rows from receipt lines and taxes', () => {
    expect(buildTaxBreakdown([{ total: 12 }], [{ id: 1, label: 'VAT', amount: 2 }], true)).toEqual([
      { rate_id: 1, label: 'VAT', rate: 20, net: 10, tax: 2, gross: 12 },
    ]);
    expect(
      buildTaxBreakdown(
        [{ total: 100 }, { total: 50 }],
        [
          { id: 1, label: 'Standard', rate: 20, amount: 20 },
          { id: 2, label: 'Reduced', rate: 5, amount: 2.5 },
        ],
        false,
      ),
    ).toEqual([
      { rate_id: 1, label: 'Standard', rate: 20, net: 100, tax: 20, gross: 120 },
      { rate_id: 2, label: 'Reduced', rate: 5, net: 50, tax: 2.5, gross: 52.5 },
    ]);
  });
});
