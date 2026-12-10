import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Currency, Product } from '../../src/api';
import {
  decodeScan,
  findByCode,
  isComposingEvent,
  isValidGtinCheckDigit,
  listenForScans,
  SCAN_GAP,
  setScaleRules,
  setScannerLayout,
} from '../../src/barcode';
import { setCurrency } from '../../src/money';

const usd: Currency = { code: 'USD', symbol: '$', position: 'left', decimals: 2, decimal_separator: '.', thousand_separator: ',' };
const jpy: Currency = { code: 'JPY', symbol: '¥', position: 'left', decimals: 0, decimal_separator: '.', thousand_separator: ',' };
const kwd: Currency = { code: 'KWD', symbol: 'KD', position: 'left_space', decimals: 3, decimal_separator: '.', thousand_separator: ',' };

afterEach(() => {
  setCurrency(usd);
  setScaleRules(null);
  setScannerLayout('auto');
});

const product = (over: Partial<Product>): Product => ({
  id: 1,
  parent_id: 0,
  type: 'simple',
  name: 'Thing',
  sku: '',
  gtin: '',
  price: 5,
  regular_price: 5,
  on_sale: false,
  tax_status: 'taxable',
  tax_class: '',
  manage_stock: false,
  stock_quantity: null,
  stock_status: 'instock',
  sold_individually: false,
  image: null,
  category_ids: [],
  ...over,
});

describe('decodeScan', () => {
  it('expands UPC-E to the UPC-A it stands for', () => {
    // Number system 0, manufacturer 012345, check 5: UPC-E 01234565 is UPC-A 012345000065.
    expect(decodeScan('01234565').lookup).toBe('012345000065');
    expect(decodeScan('1234565').lookup).toBe('012345000065');
    // The last UPC-E digit picking the pattern.
    expect(decodeScan('01234535').lookup).toBe('012300000455');
    expect(decodeScan('01234545').lookup).toBe('012340000055');
    expect(decodeScan('01234595').lookup).toBe('012345000095');
    // Number system 1.
    expect(decodeScan('11234565').lookup).toBe('112345000065');
  });

  it('leaves other codes alone', () => {
    for (const code of ['9300601000017', '81234565', '4600000000000', 'SCALE-42', '1234']) expect(decodeScan(code).lookup).toBe(code);
  });

  it('reads weight and price labels from scales scaled by 10 ** decimals()', () => {
    // Prefix 28: item 12345, 1.250 kg.
    expect(decodeScan('2812345012509')).toEqual({ lookup: '12345', qty: 1.25 });
    // Prefix 29: item 12345, 12.34 in 2-decimal USD.
    expect(decodeScan('2912345012347')).toEqual({ lookup: '12345', price: 12.34 });

    // 0-decimal JPY: embedded 01500 -> 1500 JPY.
    setCurrency(jpy);
    expect(decodeScan('2912345015007')).toEqual({ lookup: '12345', price: 1500 });

    // 3-decimal KWD: embedded 01500 -> 1.500 KWD.
    setCurrency(kwd);
    expect(decodeScan('2912345015007')).toEqual({ lookup: '12345', price: 1.5 });
  });

  it('validates GS1 Mod-10 check digits and supports configurable scale rules', () => {
    expect(isValidGtinCheckDigit('4006381333931')).toBe(true);
    expect(isValidGtinCheckDigit('4006381333932')).toBe(false);
    expect(isValidGtinCheckDigit('012345000065')).toBe(true);
    expect(isValidGtinCheckDigit('12345')).toBe(false);

    // 2812345012505 has valid EAN-13 check digit 5; 2812345012509 has wrong check digit.
    expect(decodeScan('2812345012505', { verifyCheckDigit: true })).toEqual({ lookup: '12345', qty: 1.25 });
    expect(decodeScan('2812345012509', { verifyCheckDigit: true })).toEqual({ lookup: '2812345012509' });

    // Custom UPC-A prefix-2 rule (US deli scale: 2 + 5-digit PLU + 1 check + 4-digit cents + 1 check).
    setScaleRules([{ prefixes: ['2'], format: 'upca', pluStart: 1, pluLength: 5, valueStart: 7, valueLength: 4, kind: 'price' }]);
    expect(decodeScan('212345012345')).toEqual({ lookup: '12345', price: 12.34 });
  });

  it('parses GS1-128 barcodes with Group Separator (0x1D)', () => {
    expect(decodeScan(']C101093006010000173103001250\x1d10BATCH42')).toEqual({ lookup: '9300601000017', qty: 1.25 });
  });
});

describe('findByCode', () => {
  const products = [
    product({ id: 1, sku: '12345', gtin: '012345000065' }),
    product({ id: 2, sku: 'FLAT-WHITE', gtin: '9300601000017' }),
    product({ id: 3, type: 'variable', sku: 'TEE' }),
  ];

  it('matches a UPC-E scan through its UPC-A, by GTIN or SKU', () => {
    expect(findByCode(products, '01234565')?.id).toBe(1);
    expect(findByCode(products, '1234565')?.id).toBe(1);
  });

  it('finds scale labels by their item code as a SKU', () => {
    expect(findByCode(products, '2912345012347')?.id).toBe(1);
  });

  it('still matches GTIN, UPC-A against EAN-13 and SKU, case insensitively', () => {
    expect(findByCode(products, '9300601000017')?.id).toBe(2);
    expect(findByCode(products, '09300601000017')?.id).toBe(2);
    expect(findByCode(products, 'flat-white')?.id).toBe(2);
  });
});

describe('keyboard-wedge listener', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('uses an 80ms scan gap, clears stale before, lets <4-char Enter propagate to Keypad, and resets on navigation keys', () => {
    expect(SCAN_GAP).toBe(80);
    let keyHandler!: (e: unknown) => void;
    let now = 0;
    class FakeInput {
      value = 'initial';
      dataset: Record<string, string> = {};
      dispatchEvent = vi.fn();
    }
    class FakeButton {}
    vi.stubGlobal('HTMLInputElement', FakeInput);
    vi.stubGlobal('HTMLTextAreaElement', class {});
    vi.stubGlobal('Event', class { constructor(public type: string) {} });
    vi.stubGlobal('performance', { now: () => now });
    vi.stubGlobal('window', {
      addEventListener: (_t: string, fn: (e: unknown) => void) => (keyHandler = fn),
      removeEventListener: vi.fn(),
    });

    const onScan = vi.fn();
    const stop = listenForScans(onScan);
    const input = new FakeInput();
    const button = new FakeButton();
    const fire = (
      key: string,
      target: unknown,
      stepMs = 10,
      extra: { code?: string; shiftKey?: boolean; ctrlKey?: boolean; isComposing?: boolean; keyCode?: number } = {},
    ) => {
      now += stepMs;
      const ev = { key, target, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...extra };
      keyHandler(ev);
      return ev;
    };

    // Fast <4-char digit entry (e.g. Keypad macro '500' + Enter) lets Enter propagate without triggering onScan.
    fire('5', button, 100);
    fire('0', button, 10);
    fire('0', button, 10);
    const shortEnter = fire('Enter', button, 10);
    expect(shortEnter.preventDefault).not.toHaveBeenCalled();
    expect(shortEnter.stopPropagation).not.toHaveBeenCalled();
    expect(onScan).not.toHaveBeenCalled();

    // Gap timeout clears stale `before` reference to `input`, while >=4-char bursts intercept and restore `before`.
    fire('a', input, 100);
    input.value = 'a';
    fire('9', button, 100);
    fire('8', button, 10);
    fire('7', button, 10);
    fire('6', button, 10);
    const scanEnter = fire('Enter', button, 10);
    expect(scanEnter.preventDefault).toHaveBeenCalled();
    expect(scanEnter.stopPropagation).toHaveBeenCalled();
    expect(onScan).toHaveBeenCalledWith('9876');
    expect(input.value).toBe('a');

    // ArrowDown resets burst so typing in search + ArrowDown + Enter activates the tile instead of scanning.
    onScan.mockClear();
    for (const ch of 'croiss') fire(ch, input, 60);
    fire('ArrowDown', input, 10);
    const tileEnter = fire('Enter', button, 10);
    expect(tileEnter.preventDefault).not.toHaveBeenCalled();
    expect(onScan).not.toHaveBeenCalled();

    // French AZERTY layout recovers digits from Digit* e.code and letters/symbols from AZERTY keymap.
    onScan.mockClear();
    setScannerLayout('fr_azerty');
    fire('"', button, 100, { code: 'Digit3' });
    fire('é', button, 10, { code: 'Digit2' });
    fire('a', button, 10, { code: 'KeyQ' });
    fire(')', button, 10, { code: 'Minus' });
    fire('m', button, 10, { code: 'Semicolon' });
    fire('M', button, 10, { code: 'Semicolon', shiftKey: true });
    const azertyEnter = fire('Enter', button, 10);
    expect(azertyEnter.preventDefault).toHaveBeenCalled();
    expect(onScan).toHaveBeenCalledWith('32a-mM');

    // German QWERTZ layout recovers Y/Z and -// from e.code.
    onScan.mockClear();
    setScannerLayout('de_qwertz');
    fire('z', button, 100, { code: 'KeyY' });
    fire('y', button, 10, { code: 'KeyZ' });
    fire('ß', button, 10, { code: 'Minus' });
    fire('-', button, 10, { code: 'Slash' });
    fire('Enter', button, 10);
    expect(onScan).toHaveBeenCalledWith('zy-/');

    // IME isComposing / Process / keyCode 229 aborts any burst and lets Enter commit normally.
    onScan.mockClear();
    expect(isComposingEvent({ isComposing: true } as KeyboardEvent)).toBe(true);
    expect(isComposingEvent({ key: 'Process' } as KeyboardEvent)).toBe(true);
    expect(isComposingEvent({ keyCode: 229 } as KeyboardEvent)).toBe(true);
    fire('a', input, 100);
    fire('b', input, 10);
    fire('Process', input, 10, { isComposing: true, keyCode: 229 });
    fire('c', input, 10);
    const imeEnter = fire('Enter', input, 10, { isComposing: true });
    expect(imeEnter.preventDefault).not.toHaveBeenCalled();
    expect(onScan).not.toHaveBeenCalled();

    stop();
  });
});
