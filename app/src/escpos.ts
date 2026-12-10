/**
 * ESC/POS receipt building and printing over WebUSB.
 *
 * Thermal printers sold to shops speak Epson's ESC/POS command set over USB:
 * bytes in, paper out, no driver and no print dialog. This module turns the
 * same Receipt the on-screen preview renders into that byte stream, plus the
 * two commands a shop can hear across the counter: the cash-drawer kick and
 * the auto-cutter.
 */


// The stock DOM lib in this build predates WebUSB's types; the surface the
// till uses is declared here so the rest of the module stays typed.
declare global {
interface USBEndpoint {
  endpointNumber: number;
  direction: 'in' | 'out';
  type: 'bulk' | 'interrupt' | 'isochronous';
}
interface USBAlternateInterface {
  alternateSetting?: number;
  interfaceClass: number;
  endpoints: USBEndpoint[];
}
interface USBInterface {
  interfaceNumber: number;
  alternates: USBAlternateInterface[];
}
interface USBConfiguration {
  interfaces: USBInterface[];
}
interface USBDevice {
  opened?: boolean;
  productName?: string;
  vendorId?: number;
  productId?: number;
  serialNumber?: string;
  configuration: USBConfiguration | null;
  open(): Promise<void>;
  selectConfiguration(n: number): Promise<void>;
  claimInterface(n: number): Promise<void>;
  selectAlternateInterface?(interfaceNumber: number, alternateSetting: number): Promise<void>;
  transferOut(endpoint: number, data: BufferSource): Promise<unknown>;
}
interface USBConnectionEvent extends Event {
  device: USBDevice;
}
interface USB {
  requestDevice(opts: { filters: { classCode?: number }[] }): Promise<USBDevice>;
  getDevices(): Promise<USBDevice[]>;
  addEventListener(t: 'connect' | 'disconnect', f: (e: USBConnectionEvent) => void): void;
}
interface Navigator {
  usb?: USB;
}
}

import { getKv, setKv, type Receipt } from './db';
import { decimals, getCurrency, money } from './money';
import { boot } from './state';
import { shopDateTime } from './time';
import { signal } from '@preact/signals';

// -- command helpers (bytes assembled with plain arrays; no deps) --

const ESC = 0x1b;
const GS = 0x1d;

const init = () => [ESC, 0x40]; // ESC @ : reset to defaults
const align = (n: 0 | 1 | 2) => [ESC, 0x61, n];
const bold = (on: boolean) => [ESC, 0x45, on ? 1 : 0];
const size = (w: 1 | 2, h: 1 | 2) => [GS, 0x21, (w - 1) << 4 | (h - 1)];
const feed = (n: number) => [ESC, 0x64, n]; // feed n lines
const cut = () => [GS, 0x56, 66, 0]; // partial cut
/** Kick drawer pin 2 for ~100ms: the standard pulse for Epson-compatible drawers. */
const kickDrawer = () => [ESC, 0x70, 0, 25, 250];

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

/**
 * ESC/POS printers are 8-bit, not UTF-8. Most receipt text fits CP437 after
 * transliterating accents and substituting ISO codes for non-CP437 currency symbols;
 * anything unmappable becomes '?', which prints, rather than mojibake, which doesn't.
 */
export function encodeText(s: string): number[] {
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
    } else if (code < 0x20 || code === 0x7f) {
      // Strip ASCII control characters (except \n) so product/customer text cannot inject ESC/POS commands.
      continue;
    } else if (code === 0xb0) {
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
const text = (s: string) => [...encodeText(s), 0x0a];

function fitEncoded(s: string, maxBytes: number): number[] {
  const out: number[] = [];
  for (const ch of s.normalize('NFC')) {
    const bytes = encodeText(ch);
    if (out.length + bytes.length > maxBytes) break;
    out.push(...bytes);
  }
  return out;
}

/** Left column and right column on one line, single line of padding between, measured in encoded bytes. */
const columns = (left: string, right: string, width = 42): number[] => {
  const rBytes = fitEncoded(right, Math.max(0, width - 2));
  const lBytes = fitEncoded(left, Math.max(1, width - rBytes.length - 1));
  const gap = Math.max(1, width - lBytes.length - rBytes.length);
  return [...lBytes, ...new Array<number>(gap).fill(0x20), ...rBytes, 0x0a];
};

/** Word-wrap a paragraph to the paper width in encoded bytes, for addresses and notes. */
const wrapped = (s: string, width = 42): number[] => {
  const out: number[] = [];
  for (const paragraph of s.split('\n')) {
    let line = '';
    let lineBytes = 0;
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const wordBytes = encodeText(word).length;
      if (line && lineBytes + 1 + wordBytes > width) {
        out.push(...text(line));
        line = word;
        lineBytes = wordBytes;
      } else if (!line && wordBytes > width) {
        let chunk = '';
        for (const ch of word.normalize('NFC')) {
          if (encodeText(chunk + ch).length > width && chunk) {
            out.push(...text(chunk));
            chunk = ch;
          } else {
            chunk += ch;
          }
        }
        line = chunk;
        lineBytes = encodeText(line).length;
      } else {
        line = line ? `${line} ${word}` : word;
        lineBytes = line ? encodeText(line).length : 0;
      }
    }
    out.push(...text(line));
  }
  return out;
};

export interface ThermalStoreInfo {
  name: string;
  address?: string[];
  phone?: string;
  header?: string;
  tax_number?: string;
  footer?: string;
  show_sku?: boolean;
  width?: '80' | '58' | 'a4';
}

/** The full receipt byte stream. Exposed for the byte-level unit tests. */
export function escposReceipt(r: Receipt, store: ThermalStoreInfo): number[] {
  const width = paperWidth(store.width);
  const divider = '-'.repeat(width);
  const eps = 0.5 * 10 ** -decimals();
  const out: number[] = [];
  const push = (...rows: (number | number[])[]) => {
    for (const row of rows) out.push(...(Array.isArray(row) ? row : [row]));
  };

  push(init(), align(1), bold(true), size(2, 2), text(store.name.toUpperCase()), size(1, 1), bold(false));
  if (store.address?.length) push(align(1), ...wrapped(store.address.join('\n'), width));
  if (store.phone) push(align(1), ...wrapped(store.phone, width));
  if (store.header) push(align(1), ...wrapped(store.header, width));
  if (store.tax_number) push(align(1), ...wrapped(`Tax no. ${store.tax_number}`, width));
  push(align(1), text(''));
  push(
    align(0),
    text(shopDateTime(r.date / 1000)),
    columns(r.number ? `Order ${r.number}` : 'Receipt', `${r.register} - ${r.cashier}`, width),
    text(divider),
  );

  for (const l of r.lines) {
    push(columns(`${l.qty} x ${l.name}`, money(l.total), width));
    const sub = [l.meta, store.show_sku && l.sku ? l.sku : ''].filter(Boolean).join(' · ');
    if (sub) push(...wrapped(`    ${sub}`, width));
    if (l.discount > eps) push(columns('    less discount', `-${money(l.discount)}`, width));
  }
  push(text(divider));
  if (!r.gift) {
    if (r.subtotal - r.discount > r.total - (r.prices_include_tax ? r.tax : 0) + eps || r.discount > eps) {
      push(columns('Subtotal', money(r.subtotal), width));
      if (r.discount > eps) push(columns('Discount', `-${money(r.discount)}`, width));
      for (const c of r.coupons) push(columns(`  ${c.code}`, `-${money(c.discount)}`, width));
    }
    for (const t of r.taxes) {
      push(columns(r.prices_include_tax ? `Includes ${t.label}` : t.label, money(t.amount), width));
    }
    if (r.taxExempt) push(text('Tax exempt'));
    if (r.delivery) push(columns(r.delivery.label || 'Delivery', money(r.delivery.amount), width));
    for (const f of r.fees ?? []) push(columns(f.label, money(f.amount), width));
    const totalStr = money(r.total);
    const halfWidth = Math.floor(width / 2);
    if (encodeText('TOTAL').length + 1 + encodeText(totalStr).length <= halfWidth) {
      push(bold(true), size(2, 1), columns('TOTAL', totalStr, halfWidth), size(1, 1), bold(false));
    } else {
      push(bold(true), size(1, 2), columns('TOTAL', totalStr, width), size(1, 1), bold(false));
    }
    for (const p of r.payments) {
      push(columns(p.label, money(p.amount), width));
      if (p.reference) push(...wrapped(`    Ref: ${p.reference}`, width));
      if (p.tendered !== undefined && p.change !== undefined && p.change > eps) {
        push(columns('    tendered', money(p.tendered), width), columns('    change', money(p.change), width));
      }
    }
    if (r.owed && r.owed > eps) push(columns('Still owed', money(r.owed), width));
    if (r.refunded > eps) push(columns('Refunded', `-${money(r.refunded)}`, width));
  }
  if (r.fulfil) {
    push(text(''), bold(true), text(r.fulfil.how === 'collect' ? 'TO COLLECT' : 'TO DELIVER'), bold(false));
    push(...wrapped(r.fulfil.to.join(', '), width));
  }
  if (r.customer) push(columns('Customer', r.customer, width));
  if (r.note) push(text(''), ...wrapped(`Note: ${r.note}`, width));
  if (r.copy) push(align(1), text('** COPY **'));
  if (r.gift) push(align(1), text('** GIFT RECEIPT **'));
  if (store.footer) push(align(1), text(''), ...wrapped(store.footer, width));
  push(align(1), feed(3), cut());
  return out;
}

// -- WebUSB transport --

export type PrinterErrorCode = 'driver_locked' | 'no_endpoint' | 'permission_denied' | 'unsupported' | 'unknown';

export interface PrinterError {
  code: PrinterErrorCode;
  message: string;
}

export interface PrinterDescriptor {
  vendorId?: number;
  productId?: number;
  serialNumber?: string;
}

export const printerError = signal<PrinterError | null>(null);

export const printer = {
  connected: signal(false),
  name: signal<string | null>(null),
};

let device: USBDevice | null = null;
let endpoint: USBEndpoint | null = null;
let interfaceNumber = -1;
let alternateSetting = 0;

function resetTransport(clearDevice = true) {
  if (clearDevice) device = null;
  endpoint = null;
  interfaceNumber = -1;
  alternateSetting = 0;
  printer.connected.value = false;
  printer.name.value = null;
}

function descriptorFor(d: USBDevice): PrinterDescriptor {
  return {
    ...(d.vendorId !== undefined ? { vendorId: d.vendorId } : {}),
    ...(d.productId !== undefined ? { productId: d.productId } : {}),
    ...(d.serialNumber !== undefined ? { serialNumber: d.serialNumber } : {}),
  };
}

function matchesDescriptor(d: USBDevice, saved: PrinterDescriptor): boolean {
  if (saved.serialNumber && d.serialNumber !== saved.serialNumber) return false;
  if (saved.vendorId !== undefined && d.vendorId !== saved.vendorId) return false;
  if (saved.productId !== undefined && d.productId !== saved.productId) return false;
  return saved.vendorId !== undefined || saved.productId !== undefined || !!saved.serialNumber;
}

function classifyUsbError(err: unknown, stage: 'open' | 'claim'): PrinterError {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const lower = `${name} ${msg}`.toLowerCase();
  if (stage === 'claim' || name === 'NetworkError' || lower.includes('driver') || lower.includes('claim')) {
    return { code: 'driver_locked', message: msg || 'The OS driver holds an exclusive lock on the USB printer interface.' };
  }
  if (name === 'SecurityError' || name === 'NotAllowedError' || lower.includes('access denied') || lower.includes('permission')) {
    return { code: 'permission_denied', message: msg || 'USB permission was denied.' };
  }
  return { code: 'unknown', message: msg || 'Could not open USB printer.' };
}

/**
 * Ask the user to pick the printer (a browser gesture is required for WebUSB
 * the first time; "always allow" in Chrome's picker covers later sessions,
 * and resumePrinter() reconnects automatically on boot).
 */
export async function connectPrinter(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.usb) {
    printerError.value = { code: 'unsupported', message: 'WebUSB is not supported in this browser.' };
    return false;
  }
  printerError.value = null;
  let picked: USBDevice | null = null;
  try {
    picked = await navigator.usb.requestDevice({ filters: [{ classCode: 7 }] }); // 7 = printer class
  } catch {
    // Fallback picker when class-7 yields nothing (e.g. vendor-specific 0xFF printers).
    try {
      picked = await navigator.usb.requestDevice({ filters: [] });
    } catch {
      return false; // the user closed the picker
    }
  }
  resetTransport(false);
  device = picked;
  const ok = await openDevice();
  if (ok) await setKv('printer', descriptorFor(picked)).catch(() => {});
  return ok;
}

async function openDevice(): Promise<boolean> {
  if (!device) return false;
  printerError.value = null;
  endpoint = null;
  interfaceNumber = -1;
  alternateSetting = 0;
  let stage: 'open' | 'claim' = 'open';
  try {
    await device.open();
    if (device.configuration === null) await device.selectConfiguration(1);
    const ifaceNum = findInterface(device);
    if (ifaceNum < 0 || !endpoint) {
      resetTransport(true);
      printerError.value = { code: 'no_endpoint', message: 'No bulk output endpoint found on this USB device.' };
      return false;
    }
    stage = 'claim';
    await device.claimInterface(ifaceNum);
    if (alternateSetting > 0 && device.selectAlternateInterface) {
      await device.selectAlternateInterface(ifaceNum, alternateSetting);
    }
    printer.connected.value = true;
    printer.name.value = device.productName || 'USB printer';
    return true;
  } catch (err) {
    resetTransport(true);
    printerError.value = classifyUsbError(err, stage);
    return false;
  }
}

function findInterface(d: USBDevice): number {
  const ifaces = d.configuration?.interfaces ?? [];
  // Prefer printer-class (7) interfaces with a bulk OUT endpoint, then any bulk OUT interface across alternates.
  for (const preferredClass of [7, null] as const) {
    for (const iface of ifaces) {
      for (const alt of iface.alternates) {
        if (preferredClass !== null && alt.interfaceClass !== preferredClass) continue;
        const ep = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
        if (ep) {
          endpoint = ep;
          interfaceNumber = iface.interfaceNumber;
          alternateSetting = alt.alternateSetting ?? 0;
          return interfaceNumber;
        }
      }
    }
  }
  return -1;
}

if (typeof navigator !== 'undefined') {
  navigator.usb?.addEventListener?.('connect', async (e) => {
    if (device) return;
    const candidate = (e as USBConnectionEvent).device;
    const saved = await getKv<PrinterDescriptor>('printer').catch(() => undefined);
    if (saved && !matchesDescriptor(candidate, saved)) return;
    device = candidate;
    await openDevice();
  });
  navigator.usb?.addEventListener?.('disconnect', (e) => {
    if (device && (e as USBConnectionEvent).device === device) {
      resetTransport(true);
    }
  });
}

/** Reconnect a previously paired printer on boot, without a picker. */
export async function resumePrinter(): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.usb) return false;
  try {
    const saved = await getKv<PrinterDescriptor>('printer').catch(() => undefined);
    const devices = await navigator.usb.getDevices();
    const prior = saved ? devices.find((d) => matchesDescriptor(d, saved)) : devices[0];
    if (prior) {
      device = prior;
      return await openDevice();
    }
  } catch {
    // WebUSB refused (permissions): the Settings button still works.
  }
  return false;
}

export async function printBytes(bytes: number[]): Promise<boolean> {
  if (!device || !printer.connected.value) return false;
  try {
    const data = new Uint8Array(bytes);
    if (device.opened === false && !(await openDevice())) return false;
    if (!endpoint) return false;
    // Send in 4KB chunks: some printers' buffers choke on larger transfers.
    for (let i = 0; i < data.length; i += 4096) {
      await device.transferOut(endpoint!.endpointNumber, data.slice(i, i + 4096));
    }
    return true;
  } catch {
    printer.connected.value = false;
    return false;
  }
}

/** The one-tap path: receipt to paper, then the drawer if asked. */
export async function printReceipt(r: Receipt, store: ThermalStoreInfo): Promise<boolean> {
  return await printBytes(escposReceipt(r, store));
}

export async function kick(): Promise<boolean> {
  return await printBytes(kickDrawer());
}
