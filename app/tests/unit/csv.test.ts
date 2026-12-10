import { afterEach, describe, expect, it } from 'vitest';
import { toCsv } from '../../src/csv';
import { setCurrency } from '../../src/money';

const usd = { code: 'USD', symbol: '$', position: 'left' as const, thousand_separator: ',', decimal_separator: '.', decimals: 2 };
const eurComma = { code: 'EUR', symbol: '€', position: 'left' as const, thousand_separator: '.', decimal_separator: ',', decimals: 2 };

afterEach(() => {
  setCurrency(usd);
});

describe('toCsv', () => {
  it('quotes what needs quoting', () => {
    expect(toCsv([['a,b', 'say "hi"', 3], ['two\nlines']])).toBe('"a,b","say ""hi""",3\r\n"two\nlines"');
  });

  it('keeps a product name from running as a spreadsheet formula', () => {
    expect(toCsv([['=HYPERLINK("x")', '-5', -5, '@me']])).toBe(`"'=HYPERLINK(""x"")",'-5,-5,'@me`);
  });

  it('prefixes formulas even after leading whitespace', () => {
    expect(toCsv([[' =1+1', '\t+2', '  @SUM(A1)', '\r-3']])).toBe(`' =1+1,'\t+2,'  @SUM(A1),"'\r-3"`);
  });

  it('switches default delimiter from , to ; when store currency uses comma decimals', () => {
    setCurrency(eurComma);
    expect(toCsv([['Item', 'Price'], ['a;b', '12,50']])).toBe('Item;Price\r\n"a;b";12,50');
    // Explicit delimiter overrides auto detection and bom prepends UTF-8 BOM.
    expect(toCsv([['Item', 'Price']], { delimiter: ',', bom: true })).toBe('\uFEFFItem,Price');
  });
});
