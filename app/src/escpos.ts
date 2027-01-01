/**
 * ESC/POS receipt building and printing across WebUSB, WebSerial, WebBluetooth,
 * Epson ePOS-Print, Star WebPRNT, and local print bridges.
 */
import { computed } from '@preact/signals';
import type { Receipt } from './db';
import type { FiscalReceiptInfo, TaxBreakdownRow } from './fiscal/types';
import { decimals, getCurrency, money } from './money';
import { escposQr } from './qr';
import {
  activeTransport,
  rasterizeReceipt,
  sendViaActiveTransport,
  webUsbTransport,
  type CutterMode,
  type DrawerPin,
  type EscPosCodepage,
  type PrinterDescriptor,
  type PrinterError,
  type PrinterErrorCode,
  type PrintOptions,
  type ThermalStoreInfo,
} from './print';
import { printCodepage, printCutter, printDrawerPin, printFeedLines, printRenderMode } from './prefs';
import { boot } from './state';
import { shopDateTime } from './time';

export type {
  CutterMode,
  DrawerPin,
  EscPosCodepage,
  PrinterDescriptor,
  PrinterError,
  PrinterErrorCode,
  PrintOptions,
  ThermalStoreInfo,
};

// -- command helpers (bytes assembled with plain arrays; no deps) --

const ESC = 0x1b;
const GS = 0x1d;

export const CODEPAGE_BYTES: Record<EscPosCodepage, number> = {
  cp437: 0,
  cp850: 2,
  cp858: 19,
  cp866: 17,
  cp1251: 73,
  cp1252: 16,
  wpc1256: 22,
};

const init = () => [ESC, 0x40]; // ESC @ : reset to defaults
export const selectCodepage = (cp: EscPosCodepage) => [ESC, 0x74, CODEPAGE_BYTES[cp] ?? 0];
const align = (n: 0 | 1 | 2) => [ESC, 0x61, n];
const bold = (on: boolean) => [ESC, 0x45, on ? 1 : 0];
const size = (w: 1 | 2, h: 1 | 2) => [GS, 0x21, ((w - 1) << 4) | (h - 1)];
const feed = (n: number) => [ESC, 0x64, n]; // feed n lines

export function buildCut(mode: CutterMode = 'partial'): number[] {
  if (mode === 'none') return [];
  return mode === 'full' ? [GS, 0x56, 65, 0] : [GS, 0x56, 66, 0];
}

export function buildDrawerKick(pin: DrawerPin = 'pin2'): number[] {
  if (pin === 'none') return [];
  if (pin === 'pin5') return [ESC, 0x70, 1, 25, 250];
  if (pin === 'both') return [ESC, 0x70, 0, 25, 250, ESC, 0x70, 1, 25, 250];
  return [ESC, 0x70, 0, 25, 250];
}

const CHAR_MAP: Record<string, string> = {
  '€': 'EUR', '£': 'GBP', '¥': 'JPY ', '₹': 'INR ', '₩': 'KRW ', '฿': 'THB ', '₺': 'TRY ',
  '₪': 'ILS ', '₱': 'PHP ', '₦': 'NGN ', '₫': 'VND', '₽': 'RUB ', '₴': 'UAH ', '₡': 'CRC ',
  '₲': 'PYG ', '₵': 'GHS ', '₸': 'KZT ', '৳': 'BDT ', '₨': 'PKR ', '﷼': 'SAR ', '₮': 'MNT ',
  '₭': 'LAK ', '៛': 'KHR ', '₾': 'GEL ', '₼': 'AZN ', '元': 'CNY ',
  '×': 'x', '−': '-', '–': '-', '\u2014': '-', '’': "'", '‘': "'",
  '“': '"', '”': '"', '…': '...', '•': '*', '→': '->',
  'é': 'e', 'è': 'e', 'ê': 'e', 'ë': 'e', 'á': 'a', 'à': 'a', 'â': 'a', 'ä': 'a', 'ă': 'a', 'ą': 'a', 'å': 'a',
  'ç': 'c', 'ć': 'c', 'č': 'c', 'ď': 'd', 'đ': 'd', 'ě': 'e', 'ę': 'e', 'ğ': 'g',
  'í': 'i', 'ì': 'i', 'î': 'i', 'ï': 'i', 'ı': 'i', 'İ': 'I', 'ł': 'l', 'ń': 'n', 'ň': 'n', 'ñ': 'n',
  'ó': 'o', 'ò': 'o', 'ô': 'o', 'ö': 'o', 'ø': 'o', 'ơ': 'o', 'ř': 'r',
  'ś': 's', 'š': 's', 'ş': 's', 'ș': 's', 'ť': 't', 'ț': 't',
  'ú': 'u', 'ù': 'u', 'û': 'u', 'ü': 'u', 'ů': 'u', 'ư': 'u', 'ý': 'y', 'ÿ': 'y',
  'ź': 'z', 'ż': 'z', 'ž': 'z', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe',
};
const ALL_CHAR_MAP: Record<string, string> = { ...CHAR_MAP };
for (const [k, v] of Object.entries(CHAR_MAP)) {
  const up = k.toUpperCase();
  if (!(up in ALL_CHAR_MAP)) ALL_CHAR_MAP[up] = v.toUpperCase();
}

function encodeForCodepage(ch: string, code: number, cp: EscPosCodepage): number | null {
  if (cp === 'cp858' && ch === '€') return 0xd5;
  if (cp === 'cp1252') {
    if (ch === '€') return 0x80;
    if (code >= 0xa0 && code <= 0xff) return code;
  }
  if (cp === 'cp866') {
    if (code >= 0x0410 && code <= 0x043f) return code - 0x0410 + 0x80;
    if (code >= 0x0440 && code <= 0x044f) return code - 0x0440 + 0xe0;
    if (code === 0x0401) return 0xf0;
    if (code === 0x0451) return 0xf1;
  }
  if (cp === 'cp1251') {
    if (code >= 0x0410 && code <= 0x044f) return code - 0x0410 + 0xc0;
    if (code === 0x0401) return 0xa8;
    if (code === 0x0451) return 0xb8;
  }
  if (cp === 'wpc1256') {
    if (code >= 0x0621 && code <= 0x063a) return code - 0x0621 + 0xc1;
    if (code >= 0x0641 && code <= 0x064a) return code - 0x0641 + 0xe5;
  }
  return null;
}

/**
 * ESC/POS printers are 8-bit, not UTF-8. Most receipt text fits CP437 after
 * transliterating accents and substituting ISO codes for non-CP437 currency symbols;
 * when a non-CP437 codepage is configured, native codepage bytes are emitted.
 */
export function encodeText(s: string, codepage: EscPosCodepage = 'cp437'): number[] {
  let input = s;
  const cur = getCurrency();
  if (cur.symbol && cur.code && input.includes(cur.symbol)) {
    const hasCustomCurrencyGlyph = [...cur.symbol].some((ch) => {
      const cp = ch.codePointAt(0)!;
      return cp >= 0x7f && cp !== 0xb0 && ch !== '€' && ch !== '£' && (!CHAR_MAP[ch] || cur.symbol.length > 1 || (ch === '¥' && cur.code === 'CNY'));
    });
    if (hasCustomCurrencyGlyph) {
      input = input.split(cur.symbol).join(`${cur.code} `).replace(new RegExp(`${cur.code}  +`, 'g'), `${cur.code} `);
    }
  }
  const out: number[] = [];
  for (const ch of input.normalize('NFC').replace(/\t/g, '    ')) {
    const code = ch.codePointAt(0)!;
    if (code === 0x0a || (code >= 0x20 && code < 0x7f)) {
      out.push(code);
      continue;
    }
    if (code < 0x20 || code === 0x7f) {
      // Strip ASCII control characters (except \n) so product/customer text cannot inject ESC/POS commands.
      continue;
    }
    if (codepage !== 'cp437') {
      const native = encodeForCodepage(ch, code, codepage);
      if (native !== null) {
        out.push(native);
        continue;
      }
    }
    if (code === 0xb0) {
      out.push(0xf8); // CP437 degree sign
    } else if (ALL_CHAR_MAP[ch]) {
      for (const c of ALL_CHAR_MAP[ch]) out.push(c.codePointAt(0)!);
    } else {
      const stripped = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      if (stripped && [...stripped].every((c) => c.codePointAt(0)! >= 0x20 && c.codePointAt(0)! < 0x7f)) {
        for (const c of stripped) out.push(c.codePointAt(0)!);
      } else {
        out.push(0x3f); // '?'
      }
    }
  }
  return out;
}

const paperWidth = (storeWidth?: '80' | '58' | 'a4') => ((storeWidth ?? boot.value?.store.width) === '58' ? 32 : 42);
const text = (s: string, cp: EscPosCodepage = 'cp437') => [...encodeText(s, cp), 0x0a];

function fitEncoded(s: string, maxBytes: number, cp: EscPosCodepage = 'cp437'): number[] {
  const out: number[] = [];
  for (const ch of s.normalize('NFC')) {
    const bytes = encodeText(ch, cp);
    if (out.length + bytes.length > maxBytes) break;
    out.push(...bytes);
  }
  return out;
}

/** Left column and right column on one line, single line of padding between, measured in encoded bytes. */
const columns = (left: string, right: string, width = 42, cp: EscPosCodepage = 'cp437'): number[] => {
  const rBytes = fitEncoded(right, Math.max(0, width - 2), cp);
  const lBytes = fitEncoded(left, Math.max(1, width - rBytes.length - 1), cp);
  const gap = Math.max(1, width - lBytes.length - rBytes.length);
  return [...lBytes, ...new Array<number>(gap).fill(0x20), ...rBytes, 0x0a];
};

/** Word-wrap a paragraph to the paper width in encoded bytes, for addresses and notes. */
const wrapped = (s: string, width = 42, cp: EscPosCodepage = 'cp437'): number[] => {
  const out: number[] = [];
  for (const paragraph of s.split('\n')) {
    let line = '';
    let lineBytes = 0;
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const wordBytes = encodeText(word, cp).length;
      if (line && lineBytes + 1 + wordBytes > width) {
        out.push(...text(line, cp));
        line = word;
        lineBytes = wordBytes;
      } else if (!line && wordBytes > width) {
        let chunk = '';
        for (const ch of word.normalize('NFC')) {
          if (encodeText(chunk + ch, cp).length > width && chunk) {
            out.push(...text(chunk, cp));
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        line = chunk;
        lineBytes = encodeText(line, cp).length;
      } else {
        line = line ? `${line} ${word}` : word;
        lineBytes = line ? encodeText(line, cp).length : 0;
      }
    }
    out.push(...text(line, cp));
  }
  return out;
};

export type ThermalReceipt = Receipt & {
  fiscal?: FiscalReceiptInfo;
  fiscalNumber?: string;
  fiscalHash?: string;
  fiscalQr?: string;
  copyNumber?: number;
  taxBreakdown?: TaxBreakdownRow[];
};

/** The full receipt byte stream. Exposed for the byte-level unit tests. */
export function escposReceipt(r: ThermalReceipt, store: ThermalStoreInfo, opts?: PrintOptions): number[] {
  const cp = opts?.codepage ?? 'cp437';
  const width = paperWidth(opts?.width ?? store.width);
  const divider = '-'.repeat(width);
  const eps = 0.5 * 10 ** -decimals();
  const out: number[] = [];
  const push = (...rows: (number | number[])[]) => {
    for (const row of rows) out.push(...(Array.isArray(row) ? row : [row]));
  };

  push(init());
  if (cp !== 'cp437') push(selectCodepage(cp));
  push(align(1), bold(true), size(2, 2), text(store.name.toUpperCase(), cp), size(1, 1), bold(false));
  if (store.address?.length) push(align(1), ...wrapped(store.address.join('\n'), width, cp));
  if (store.phone) push(align(1), ...wrapped(store.phone, width, cp));
  if (store.header) push(align(1), ...wrapped(store.header, width, cp));
  if (store.tax_number) push(align(1), ...wrapped(`Tax no. ${store.tax_number}`, width, cp));
  push(align(1), text('', cp));
  push(
    align(0),
    text(shopDateTime(r.date / 1000), cp),
    columns(r.number ? `Order ${r.number}` : 'Receipt', `${r.register} - ${r.cashier}`, width, cp),
    text(divider, cp),
  );

  for (const l of r.lines) {
    push(columns(`${l.qty} x ${l.name}`, money(l.total), width, cp));
    const sub = [l.meta, store.show_sku && l.sku ? l.sku : ''].filter(Boolean).join(' · ');
    if (sub) push(...wrapped(`    ${sub}`, width, cp));
    if (l.discount > eps) push(columns('    less discount', `-${money(l.discount)}`, width, cp));
  }
  push(text(divider, cp));
  if (!r.gift) {
    if (r.subtotal - r.discount > r.total - (r.prices_include_tax ? r.tax : 0) + eps || r.discount > eps) {
      push(columns('Subtotal', money(r.subtotal), width, cp));
      if (r.discount > eps) push(columns('Discount', `-${money(r.discount)}`, width, cp));
      for (const c of r.coupons) push(columns(`  ${c.code}`, `-${money(c.discount)}`, width, cp));
    }
    for (const t of r.taxes) {
      push(columns(r.prices_include_tax ? `Includes ${t.label}` : t.label, money(t.amount), width, cp));
    }
    const breakdown = r.taxBreakdown ?? r.fiscal?.tax_breakdown;
    if (breakdown?.length) {
      push(text(divider, cp), columns('Tax rate', 'Net / Tax / Gross', width, cp));
      for (const b of breakdown) {
        push(columns(`${b.label} (${b.rate}%)`, `${money(b.net)} / ${money(b.tax)} / ${money(b.gross)}`, width, cp));
      }
    }
    if (r.taxExempt) push(text('Tax exempt', cp));
    if (r.delivery) push(columns(r.delivery.label || 'Delivery', money(r.delivery.amount), width, cp));
    for (const f of r.fees ?? []) push(columns(f.label, money(f.amount), width, cp));
    const totalStr = money(r.total);
    const halfWidth = Math.floor(width / 2);
    if (encodeText('TOTAL', cp).length + 1 + encodeText(totalStr, cp).length <= halfWidth) {
      push(bold(true), size(2, 1), columns('TOTAL', totalStr, halfWidth, cp), size(1, 1), bold(false));
    } else {
      push(bold(true), size(1, 2), columns('TOTAL', totalStr, width, cp), size(1, 1), bold(false));
    }
    for (const p of r.payments) {
      push(columns(p.label, money(p.amount), width, cp));
      if (p.reference) push(...wrapped(`    Ref: ${p.reference}`, width, cp));
      if (p.tendered !== undefined && p.change !== undefined && p.change > eps) {
        push(columns('    tendered', money(p.tendered), width, cp), columns('    change', money(p.change), width, cp));
      }
    }
    if (r.owed && r.owed > eps) push(columns('Still owed', money(r.owed), width, cp));
    if (r.refunded > eps) push(columns('Refunded', `-${money(r.refunded)}`, width, cp));
  }
  if (r.fulfil && !r.gift) {
    push(text('', cp), bold(true), text(r.fulfil.how === 'collect' ? 'TO COLLECT' : 'TO DELIVER', cp), bold(false));
    push(...wrapped(r.fulfil.to.join(', '), width, cp));
  }
  if (r.customer && !r.gift) push(columns('Customer', r.customer, width, cp));
  if (r.note) push(text('', cp), ...wrapped(`Note: ${r.note}`, width, cp));
  const copyNum = r.copyNumber ?? r.fiscal?.copy_number;
  if (r.gift) {
    push(align(1), text('** GIFT RECEIPT **', cp));
  } else if (r.copy || (copyNum && copyNum > 0)) {
    push(align(1), text(copyNum && copyNum > 0 ? `** COPY #${copyNum} **` : '** COPY **', cp));
  }
  if (!r.gift) {
    const docNum = r.fiscalNumber ?? r.fiscal?.doc_number;
    const entryHash = r.fiscalHash ?? r.fiscal?.entry_hash;
    if (docNum) push(align(0), columns('Fiscal doc', docNum, width, cp));
    if (entryHash) push(align(0), columns('Hash', entryHash.slice(0, 16), width, cp));
    const qrData = r.fiscalQr ?? r.fiscal?.qr_data ?? (docNum && entryHash ? `${docNum}|${entryHash.slice(0, 16)}` : '');
    if (qrData) push(align(1), ...Array.from(escposQr(qrData)));
  }
  if (store.footer) push(align(1), text('', cp), ...wrapped(store.footer, width, cp));
  const feedCount = Math.max(0, Math.min(12, opts?.feedLines ?? 3));
  push(align(1), feed(feedCount), buildCut(opts?.cutter));
  return out;
}

export const buildEscPos = escposReceipt;

// -- Transport wiring (delegates to PrintTransport registry while preserving existing exports) --

export const printerError = computed<PrinterError | null>(() => activeTransport().status().error);

export const printer = {
  connected: computed(() => activeTransport().status().connected),
  name: computed(() => activeTransport().status().name),
};

export async function connectPrinter(config?: Record<string, unknown>): Promise<boolean> {
  return await activeTransport().connect(config);
}

export async function resumePrinter(): Promise<boolean> {
  return await activeTransport().resume();
}

export async function disconnectPrinter(): Promise<void> {
  await activeTransport().disconnect();
}

export async function printBytes(bytes: number[] | Uint8Array): Promise<boolean> {
  return await sendViaActiveTransport(bytes);
}

/** The one-tap path: receipt to paper using configured render mode, codepage, feed, and cutter. */
export async function printReceipt(r: ThermalReceipt, store: ThermalStoreInfo, opts?: PrintOptions): Promise<boolean> {
  const effectiveOpts: PrintOptions = {
    codepage: opts?.codepage ?? printCodepage.value,
    cutter: opts?.cutter ?? printCutter.value,
    feedLines: opts?.feedLines ?? printFeedLines.value,
    renderMode: opts?.renderMode ?? printRenderMode.value,
    width: opts?.width ?? store.width,
    rtl: opts?.rtl ?? !!boot.value?.rtl,
  };
  if (effectiveOpts.renderMode === 'raster') {
    const raster = await rasterizeReceipt(r, store, effectiveOpts).catch(() => []);
    if (raster.length) return await printBytes(raster);
  }
  return await printBytes(escposReceipt(r, store, effectiveOpts));
}

export async function kick(pin?: DrawerPin): Promise<boolean> {
  const bytes = buildDrawerKick(pin ?? printDrawerPin.value);
  if (!bytes.length) return false;
  return await printBytes(bytes);
}

export { webUsbTransport };
