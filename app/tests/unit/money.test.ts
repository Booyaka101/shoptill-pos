import { afterEach, describe, expect, it } from 'vitest';
import type { Currency } from '../../src/api';
import { applyCashRounding, formatDecimal, getCurrency, money, parseAmount, parseDecimal, quickCash, round, roundCash5c, setCurrency } from '../../src/money';

const usd: Currency = { code: 'USD', symbol: '$', position: 'left', decimals: 2, decimal_separator: '.', thousand_separator: ',' };
const eur: Currency = { code: 'EUR', symbol: '€', position: 'right_space', decimals: 2, decimal_separator: ',', thousand_separator: '.' };
const sek: Currency = { code: 'SEK', symbol: 'kr', position: 'right_space', decimals: 2, decimal_separator: ',', thousand_separator: ' ' };
const jpy: Currency = { code: 'JPY', symbol: '¥', position: 'left', decimals: 0, decimal_separator: '.', thousand_separator: ',' };
const inr: Currency = { code: 'INR', symbol: '₹', position: 'left', decimals: 2, decimal_separator: '.', thousand_separator: ',' };
const idr: Currency = { code: 'IDR', symbol: 'Rp', position: 'left', decimals: 0, decimal_separator: ',', thousand_separator: '.' };
const vnd: Currency = { code: 'VND', symbol: '₫', position: 'right', decimals: 0, decimal_separator: ',', thousand_separator: '.' };
const krw: Currency = { code: 'KRW', symbol: '₩', position: 'left', decimals: 0, decimal_separator: '.', thousand_separator: ',' };

afterEach(() => setCurrency(usd));

describe('money', () => {
  it('formats like wc_price', () => {
    setCurrency(usd);
    expect(money(1234.5)).toBe('$1,234.50');
    expect(money(-3.1)).toBe('-$3.10');
    setCurrency(eur);
    expect(money(1234.5)).toBe('1.234,50 €');
    setCurrency(jpy);
    expect(money(1234.4)).toBe('¥1,234');
  });

  it('formats INR amounts with lakh/crore grouping and exposes getCurrency()', () => {
    setCurrency(inr);
    expect(getCurrency().code).toBe('INR');
    expect(money(100000)).toBe('₹1,00,000.00');
    expect(money(1234567.5)).toBe('₹12,34,567.50');
  });
});

describe('parseAmount', () => {
  it('reads the shop format', () => {
    setCurrency(usd);
    expect(parseAmount('1,234.56')).toBe(1234.56);
    setCurrency(eur);
    expect(parseAmount('1.234,56')).toBe(1234.56);
    expect(parseAmount('2,50')).toBe(2.5);
    setCurrency(sek);
    expect(parseAmount('1 234,56')).toBe(1234.56);
  });

  it('takes a plain dot as the decimal point when dot is not the thousand separator', () => {
    setCurrency(eur);
    expect(parseAmount('2.50')).toBe(2.5);
    setCurrency(sek);
    expect(parseAmount('19.95')).toBe(19.95);
    expect(parseAmount('1.500')).toBe(1.5);
  });

  it('treats dot-thousands 1.500 as 1500 in comma-decimal locales', () => {
    setCurrency(eur);
    expect(parseAmount('1.500')).toBe(1500);
    expect(parseAmount('12.500,75')).toBe(12500.75);
    expect(parseAmount('1,500')).toBe(1.5);
    expect(parseAmount('1.234.567')).toBe(1234567);

    setCurrency(idr);
    expect(parseAmount('1.500')).toBe(1500);
    expect(parseAmount('12.50')).toBeNaN();
  });

  it('supports Indian lakh/crore grouping and rejects malformed groupings', () => {
    setCurrency(inr);
    expect(parseAmount('1,00,000.00')).toBe(100000);
    expect(parseAmount('12,34,567.5')).toBe(1234567.5);
    expect(parseAmount('1,23,4')).toBeNaN();
    expect(parseAmount('1,234,56')).toBeNaN();
  });

  it('normalizes Unicode digits, Unicode separators, and BiDi marks', () => {
    setCurrency(usd);
    expect(parseAmount('١٬٢٣٤٫٥٦')).toBe(1234.56);
    expect(parseAmount('۱۲۳۴.۵')).toBe(1234.5);
    expect(parseAmount('१२३४.५०')).toBe(1234.5);
    expect(parseAmount('１２３４．５６')).toBe(1234.56);
    expect(parseAmount('\u200f−42.50')).toBe(-42.5);

    setCurrency(eur);
    expect(parseAmount('١٬٥٠٠')).toBe(1500);
    expect(parseAmount('١٢٫٥٠')).toBe(12.5);
  });

  it('ignores symbols, reads blank as 0 and anything else as not a number', () => {
    expect(parseAmount(' $4.20 ')).toBe(4.2);
    expect(parseAmount('')).toBe(0);
    for (const junk of ['abc', '3.5.0', '2-3', '1,23,4', '4e2']) expect(parseAmount(junk)).toBeNaN();
  });

  it('rejects amounts that overflow instead of sending Infinity as null in JSON', () => {
    expect(parseAmount('9'.repeat(400))).toBeNaN();
    expect(parseAmount('-' + '9'.repeat(400))).toBeNaN();
  });

  it('groups thousands only in threes for standard locales, and never with the decimal separator', () => {
    setCurrency(usd);
    expect(parseAmount('3,50')).toBe(3.5);
    expect(parseAmount('3,500')).toBe(3500);
    expect(parseAmount('1,234,567')).toBe(1234567);
    expect(parseAmount('.5')).toBe(0.5);
    setCurrency(jpy);
    expect(parseAmount('45.000')).toBe(45000);
    expect(parseAmount('45,000')).toBe(45000);
    expect(parseAmount('12.50')).toBeNaN();
    expect(parseAmount('12,5')).toBeNaN();
    expect(parseAmount('.5')).toBeNaN();
  });
});

describe('parseDecimal & formatDecimal', () => {
  it('parses fractional quantities and percentages even in 0-decimal currencies', () => {
    setCurrency(jpy);
    expect(parseDecimal('1.25')).toBe(1.25);
    expect(parseDecimal('7.5')).toBe(7.5);
    expect(parseDecimal('١٫٧٥')).toBe(1.75);

    setCurrency(eur);
    expect(parseDecimal('1,5')).toBe(1.5);
    expect(parseDecimal('1.500')).toBe(1500);
    expect(parseDecimal('-2.5', { allowNegative: false })).toBeNaN();
    expect(parseDecimal('7,5', { decimalSeparator: ',', thousandSeparator: '.' })).toBe(7.5);
  });

  it('formats editable decimals using the shop separator without trailing zeros', () => {
    setCurrency(usd);
    expect(formatDecimal(3.5)).toBe('3.5');
    expect(formatDecimal(1.23456, 3)).toBe('1.235');
    expect(formatDecimal(-0)).toBe('0');
    expect(formatDecimal(Number.NaN)).toBe('');

    setCurrency(eur);
    expect(formatDecimal(3.5)).toBe('3,5');
  });
});

describe('quickCash', () => {
  it('offers notes to the size of the sum', () => {
    expect(quickCash(4.66)).toEqual([4.66, 5, 10, 20, 50]);
    expect(quickCash(1234)).toEqual([1234, 1250, 1300, 1400, 1500]);
    expect(quickCash(47500)).toEqual([47500, 48000, 50000]);
    expect(quickCash(45000)).toEqual([45000, 46000, 50000]);
  });

  it('handles due <= 0, sub-unit amounts, and 0-decimal JPY notes', () => {
    expect(quickCash(0)).toEqual([]);
    expect(quickCash(-5)).toEqual([]);
    expect(quickCash(Number.NaN)).toEqual([]);
    expect(quickCash(0.5)).toEqual([0.5, 1, 2, 5, 10]);
    expect(quickCash(1)).toEqual([1, 2, 5, 10, 20]);
    setCurrency(jpy);
    expect(quickCash(1500)).toEqual([1500, 1600, 2000, 5000, 10000]);
    expect(quickCash(800)).toEqual([800, 1000, 5000, 10000]);
    expect(quickCash(85000)).toEqual([85000, 86000, 90000]);
  });

  it('caps high-nominal quickCash steps at circulating banknotes for IDR, VND, and KRW', () => {
    setCurrency(idr);
    expect(quickCash(45_000_000)).toEqual([45_000_000]);
    expect(quickCash(45_050_000)).toEqual([45_050_000, 45_100_000]);
    expect(quickCash(185_000)).toEqual([185_000, 190_000, 200_000]);

    setCurrency(vnd);
    expect(quickCash(12_000_000)).toEqual([12_000_000]);
    expect(quickCash(12_100_000)).toEqual([12_100_000, 12_500_000]);

    setCurrency(krw);
    expect(quickCash(1_230_000)).toEqual([1_230_000, 1_250_000]);
  });
});

describe('round', () => {
  it('rounds to the shop decimals', () => {
    expect(round(1.005)).toBe(1.01);
    setCurrency(jpy);
    expect(round(12.5)).toBe(13);
  });
});

describe('roundCash5c & applyCashRounding', () => {
  it('rounds boundary values to nearest 5 cents across half_up, half_even, down, and up', () => {
    expect(roundCash5c(10.0)).toBe(10);
    expect(roundCash5c(10.05)).toBe(10.05);
    expect(roundCash5c(4.52)).toBe(4.5);
    expect(roundCash5c(4.53)).toBe(4.55);

    // Midpoint 4.525 (90.5 units of 0.05): half_up -> 4.55, half_even -> 4.50 (floor 90 is even).
    expect(roundCash5c(4.525, 'half_up')).toBe(4.55);
    expect(roundCash5c(4.525, 'half_even')).toBe(4.5);
    // Midpoint 4.575 (91.5 units): half_even -> 4.60 (92 is even).
    expect(roundCash5c(4.575, 'half_even')).toBe(4.6);

    expect(roundCash5c(4.54, 'down')).toBe(4.5);
    expect(roundCash5c(4.51, 'up')).toBe(4.55);
    expect(roundCash5c(-4.52)).toBe(-4.5);
    expect(roundCash5c(0)).toBe(0);
  });

  it('returns unrounded cashDue with zero roundingDiff when disabled or non-positive', () => {
    expect(applyCashRounding(4.52, 'none')).toEqual({ cashDue: 4.52, roundingDiff: 0 });
    expect(applyCashRounding(4.52, undefined)).toEqual({ cashDue: 4.52, roundingDiff: 0 });
    expect(applyCashRounding(0, '5c')).toEqual({ cashDue: 0, roundingDiff: 0 });
    expect(applyCashRounding(4.52, '5c')).toEqual({ cashDue: 4.5, roundingDiff: -0.02 });
    expect(applyCashRounding(4.53, '5c')).toEqual({ cashDue: 4.55, roundingDiff: 0.02 });
  });
});
