import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '../../src/api';
import { decodeScan, findByCode, listenForScans, SCAN_GAP } from '../../src/barcode';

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

  it('reads weight and price labels from scales', () => {
    // Prefix 28: item 12345, 1.250 kg.
    expect(decodeScan('2812345012509')).toEqual({ lookup: '12345', qty: 1.25 });
    // Prefix 29: item 12345, 12.34 of the shop's currency.
    expect(decodeScan('2912345012347')).toEqual({ lookup: '12345', price: 12.34 });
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
    const fire = (key: string, target: unknown, stepMs = 10) => {
      now += stepMs;
      const ev = { key, target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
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

    stop();
  });
});
