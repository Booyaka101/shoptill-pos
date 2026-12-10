import type { Currency } from './api';
import { phpRound } from './totals';

let currency: Currency = {
  code: 'USD',
  symbol: '$',
  position: 'left',
  decimals: 2,
  decimal_separator: '.',
  thousand_separator: ',',
};

export function setCurrency(c: Currency) {
  currency = c;
}

export function getCurrency(): Currency {
  return currency;
}

export function decimals() {
  return currency.decimals;
}

function groupWhole(whole: string): string {
  const sep = currency.thousand_separator;
  if (!sep || whole.length <= 3) return whole;
  if (currency.code === 'INR') {
    return whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, sep) + sep + whole.slice(-3);
  }
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

/** Formats like wc_price(): the shop's symbol position and separators. */
export function money(amount: number): string {
  const negative = amount < 0;
  const [whole, frac] = Math.abs(amount).toFixed(currency.decimals).split('.');
  const grouped = groupWhole(whole);
  const number = frac ? grouped + currency.decimal_separator + frac : grouped;
  const s = currency.symbol;
  const formatted = {
    left: s + number,
    right: number + s,
    left_space: `${s} ${number}`,
    right_space: `${number} ${s}`,
  }[currency.position] ?? s + number;
  return negative ? `-${formatted}` : formatted;
}

function normalizeDigits(input: string, dec: string, sep: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 0x0660 && code <= 0x0669) out += String(code - 0x0660);
    else if (code >= 0x06f0 && code <= 0x06f9) out += String(code - 0x06f0);
    else if (code >= 0x0966 && code <= 0x096f) out += String(code - 0x0966);
    else if (code >= 0xff10 && code <= 0xff19) out += String(code - 0xff10);
    else if (ch === '\u2212' || ch === '\uff0d') out += '-';
    else if (ch === '\uff0e') out += '.';
    else if (ch === '\uff0c') out += ',';
    else if (ch === '\u066b') out += dec;
    else if (ch === '\u066c') out += sep || ',';
    else if (code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) continue;
    else out += ch;
  }
  return out;
}

function isValidGrouping(intPart: string, groups: string[]): boolean {
  if (groups.length <= 1) return true;
  const seps = intPart.match(/[.,]/g) ?? [];
  if (seps.some((ch) => ch !== seps[0])) return false;
  const western = /^\d{1,3}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g));
  const indian =
    groups.length >= 3 &&
    /^\d{1,2}$/.test(groups[0]) &&
    groups.slice(1, -1).every((g) => /^\d{2}$/.test(g)) &&
    /^\d{3}$/.test(groups[groups.length - 1]);
  return western || indian;
}

function parseLocaleNumber(
  input: string,
  opts: { dec: string; sep: string; symbol?: string; allowDecimal: boolean; allowNegative?: boolean },
): number {
  const { dec, sep, symbol, allowDecimal, allowNegative = true } = opts;
  let s = normalizeDigits(input, dec, sep).replace(/\s/g, '');
  if (symbol) s = s.split(symbol).join('');
  if (sep && sep !== '.' && sep !== ',') s = s.split(sep).join('');
  if (sep === "'" || sep === '\u2019') s = s.replace(/['\u2018\u2019]/g, '');
  if (!s) return 0;
  if (!/^-?[\d.,]*\d[\d.,]*$/.test(s)) return NaN;
  const sign = s.startsWith('-') ? '-' : '';
  if (sign && !allowNegative) return NaN;
  const body = s.slice(sign.length);
  const last = Math.max(body.lastIndexOf('.'), body.lastIndexOf(','));
  const mark = body[last];
  const after = body.slice(last + 1);
  const grouping =
    last < 0 ||
    body.indexOf(mark) !== last ||
    (after.length === 3 && (!allowDecimal || (mark === sep && mark !== dec) || (mark !== dec && mark !== '.')));
  const intPart = grouping ? body : body.slice(0, last);
  const groups = intPart.split(/[.,]/);
  if (!isValidGrouping(intPart, groups)) return NaN;
  if (!grouping && !allowDecimal) return NaN;
  const amount = Number(`${sign}${groups.join('') || '0'}${grouping ? '' : `.${after}`}`);
  return Number.isFinite(amount) ? amount : NaN;
}

/**
 * Parses typed currency input in the shop's number format: 0 when blank, NaN when it isn't a number.
 * Respects decimal and thousand separators while accepting a lone "." as decimal when it isn't the
 * shop's thousand grouping mark.
 */
export function parseAmount(input: string): number {
  return parseLocaleNumber(input, {
    dec: currency.decimal_separator,
    sep: currency.thousand_separator,
    symbol: currency.symbol,
    allowDecimal: currency.decimals > 0,
  });
}

/** Parses non-currency decimals (quantities, stock counts, percentages) even in 0-decimal currencies. */
export function parseDecimal(
  raw: string,
  opts?: { decimalSeparator?: string; thousandSeparator?: string; allowNegative?: boolean },
): number {
  return parseLocaleNumber(raw, {
    dec: opts?.decimalSeparator ?? currency.decimal_separator,
    sep: opts?.thousandSeparator ?? currency.thousand_separator,
    allowDecimal: true,
    allowNegative: opts?.allowNegative ?? true,
  });
}

/** Formats a decimal number for editable inputs using the shop's decimal separator without trailing zeros. */
export function formatDecimal(n: number, maxDecimals = 6): string {
  if (!Number.isFinite(n)) return '';
  const rounded = phpRound(n, maxDecimals);
  return String(rounded === 0 ? 0 : rounded).replace('.', currency.decimal_separator);
}

const MAX_NOTE: Record<string, number> = {
  IDR: 100_000,
  VND: 500_000,
  KRW: 50_000,
  JPY: 10_000,
  CLP: 20_000,
  COP: 100_000,
  PYG: 100_000,
  HUF: 20_000,
  ISK: 10_000,
};

/** Round amounts a customer is likely to hand over for a given amount due, scaled to the size of the sum. */
export function quickCash(due: number): number[] {
  if (!Number.isFinite(due) || due <= 0) return [];
  const out = new Set<number>([due]);
  const unit = due < 1 ? 1 : 10 ** Math.max(0, Math.floor(Math.log10(due)) - 2);
  const maxNote = MAX_NOTE[currency.code];
  const steps =
    due <= 1
      ? currency.decimals > 0
        ? [0.5, 1, 2, 5, 10, 20]
        : [1, 2, 5, 10, 20, 50]
      : currency.decimals === 0
        ? [5, 10, 20, 50, 100, 500, 1000, 5000, 10000]
        : [5, 10, 20, 50, 100];
  for (const n of steps) {
    const rawStep = n * unit;
    const step = maxNote && due > 1 ? Math.min(rawStep, maxNote) : rawStep;
    const up = phpRound(Math.ceil(due / step) * step, currency.decimals);
    if (up > due) out.add(up);
  }
  return [...out].sort((a, b) => a - b).slice(0, 5);
}

export function round(amount: number): number {
  return phpRound(amount, currency.decimals);
}

export type CashRoundingMode = 'half_up' | 'half_even' | 'down' | 'up';

/** Rounds a cash amount to the nearest 5 cents (Swedish/CH/AU/CA/NZ/FI/NL cash rounding). */
export function roundCash5c(amount: number, mode: CashRoundingMode = 'half_up'): number {
  if (!Number.isFinite(amount) || amount === 0) return 0;
  const sign = amount < 0 ? -1 : 1;
  const units = Number((Math.abs(amount) / 0.05).toPrecision(15));
  const floor = Math.floor(units);
  const diff = units - floor;
  let roundedUnits: number;
  if (diff < 1e-9) roundedUnits = floor;
  else if (mode === 'down') roundedUnits = floor;
  else if (mode === 'up') roundedUnits = floor + 1;
  else if (diff > 0.5) roundedUnits = floor + 1;
  else if (diff < 0.5) roundedUnits = floor;
  else if (mode === 'half_even') roundedUnits = floor % 2 === 0 ? floor : floor + 1;
  else roundedUnits = floor + 1;
  return sign * phpRound(roundedUnits * 0.05, 2);
}

export function applyCashRounding(
  due: number,
  setting: 'none' | '5c' | undefined,
  mode: CashRoundingMode = 'half_up',
): { cashDue: number; roundingDiff: number } {
  if (setting !== '5c' || due <= 0) return { cashDue: round(due), roundingDiff: 0 };
  const cashDue = roundCash5c(due, mode);
  return { cashDue, roundingDiff: phpRound(cashDue - due, 2) };
}
