import type { Product } from './api';
import { decimals } from './money';

/** Keys closer together than this are a scanner, not a person. */
export const SCAN_GAP = 80;

export type ScannerLayout = 'auto' | 'us_qwerty' | 'fr_azerty' | 'de_qwertz';

export interface ScaleBarcodeRule {
  prefixes: string[];
  format: 'ean13' | 'upca';
  pluStart: number;
  pluLength: number;
  embeddedCheckDigit?: boolean;
  valueStart: number;
  valueLength: number;
  kind: 'weight_kg' | 'weight_lb' | 'price' | 'units';
  divisor?: number;
  verifyCheckDigit?: boolean;
}

export const DEFAULT_SCALE_RULES: ScaleBarcodeRule[] = [
  { prefixes: ['28'], format: 'ean13', pluStart: 2, pluLength: 5, valueStart: 7, valueLength: 5, kind: 'weight_kg', divisor: 1000 },
  { prefixes: ['29'], format: 'ean13', pluStart: 2, pluLength: 5, valueStart: 7, valueLength: 5, kind: 'price' },
];

let configuredScaleRules: ScaleBarcodeRule[] | null = null;
let scannerLayout: ScannerLayout = 'auto';

export function setScaleRules(rules: ScaleBarcodeRule[] | null) {
  configuredScaleRules = rules && rules.length ? rules : null;
}

export function setScannerLayout(layout: ScannerLayout) {
  scannerLayout = layout;
}

/** True when a keyboard event belongs to an active IME composition session. */
export function isComposingEvent(e: KeyboardEvent, composing = false): boolean {
  return composing || !!e.isComposing || e.key === 'Process' || e.keyCode === 229;
}

const subscribers = new Set<(code: string) => void>();

/**
 * USB and Bluetooth scanners act as keyboards: a burst of keys a few ms apart, then Enter. Humans
 * don't type that fast, so a burst ending in Enter is a scan wherever focus is.
 */
export function listenForScans(onScan: (code: string) => void) {
  if (!subscribers.size) window.addEventListener('keydown', onKey, true);
  subscribers.add(onScan);
  return () => {
    subscribers.delete(onScan);
    if (!subscribers.size) window.removeEventListener('keydown', onKey, true);
  };
}

let buffer = '';
let last = 0;
// The field focused when the burst began, as it was, so a scan typed over its selected text can be undone.
let before: { field: HTMLInputElement | HTMLTextAreaElement; value: string } | null = null;

function restoreBefore() {
  if (before && before.field.value !== before.value) {
    before.field.value = before.value;
    before.field.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

const AZERTY_CODES: Record<string, [string, string]> = {
  KeyQ: ['a', 'A'],
  KeyW: ['z', 'Z'],
  KeyA: ['q', 'Q'],
  KeyZ: ['w', 'W'],
  Semicolon: ['m', 'M'],
  KeyM: [',', '?'],
  Comma: [';', '.'],
  Period: [':', '/'],
  Slash: ['!', '?'],
  Minus: ['-', '_'],
};

const QWERTZ_CODES: Record<string, [string, string]> = {
  KeyY: ['z', 'Z'],
  KeyZ: ['y', 'Y'],
  Minus: ['-', '_'],
  Slash: ['/', '?'],
};

function recoverScanChar(e: KeyboardEvent): string | null {
  if (e.ctrlKey || e.altKey || e.metaKey) return null;
  const code = e.code ?? '';
  const digitMatch = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digitMatch && (!e.shiftKey || code.startsWith('Numpad') || scannerLayout === 'fr_azerty')) {
    return digitMatch[1];
  }
  if (scannerLayout === 'fr_azerty' && AZERTY_CODES[code]) {
    return AZERTY_CODES[code][e.shiftKey ? 1 : 0];
  }
  if (scannerLayout === 'de_qwertz' && QWERTZ_CODES[code]) {
    return QWERTZ_CODES[code][e.shiftKey ? 1 : 0];
  }
  return e.key.length === 1 ? e.key : null;
}

function onKey(e: KeyboardEvent) {
  if (isComposingEvent(e)) {
    buffer = '';
    before = null;
    last = 0;
    return;
  }
  const now = performance.now();
  if (now - last > SCAN_GAP) {
    buffer = '';
    before = null;
  }
  last = now;
  const isGs =
    e.key === '\x1d' ||
    e.key === 'GroupSeparator' ||
    (!!e.ctrlKey && !e.altKey && !e.metaKey && (e.key === ']' || e.code === 'BracketRight'));
  if (isGs) {
    if (!buffer) before = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement ? { field: e.target, value: e.target.value } : null;
    buffer += '\x1d';
    if (e.ctrlKey) e.preventDefault();
    return;
  }
  // Scanners can be set to end the code with Enter or Tab; a person can't type this fast either way.
  if (e.key === 'Enter' || e.key === 'Tab') {
    // A field marked data-scan (a coupon, a loyalty card) is asking for the code, so it keeps it.
    if (buffer.length >= 4 && !(e.target instanceof HTMLInputElement && 'scan' in e.target.dataset)) {
      e.preventDefault();
      e.stopPropagation();
      // The scanner also typed into whatever field had focus; put it back.
      restoreBefore();
      const code = buffer;
      [...subscribers].forEach((fn) => fn(code));
    }
    buffer = '';
    before = null;
    return;
  }
  const ch = recoverScanChar(e);
  if (ch === null) {
    // Navigation/editing keys break a key burst (e.g. typing in search then ArrowDown + Enter on a tile).
    if (e.key !== 'Shift' && e.key !== 'CapsLock') {
      buffer = '';
      before = null;
      last = 0;
    }
    return;
  }
  if (!buffer) before = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement ? { field: e.target, value: e.target.value } : null;
  buffer += ch;
}

// A UPC-A code is an EAN-13 with a leading zero, and scanners and shops write it either way.
export const gtinKey = (s: string) => (/^\d+$/.test(s) ? s.replace(/^0+/, '') : s);

/** Verifies a GS1 Mod-10 check digit for EAN-8, UPC-A, EAN-13, or GTIN-14 barcodes. */
export function isValidGtinCheckDigit(code: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  let sum = 0;
  for (let i = code.length - 2, pos = 0; i >= 0; i--, pos++) {
    sum += Number(code[i]) * (pos % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10 === Number(code[code.length - 1]);
}

/** Expands a UPC-E code to the UPC-A it stands for, or leaves anything else alone. */
export function upceToUpca(code: string): string {
  // Eight digits with a number system of 0 or 1, or seven without one, is a compressed UPC-A.
  if (!/^\d+$/.test(code) || (code.length !== 7 && (code.length !== 8 || !/^[01]/.test(code)))) return code;
  const ns = code.length === 8 ? code[0] : '0';
  const d = code.slice(-7, -1);
  const body =
    '012'.includes(d[5]) ? d.slice(0, 2) + d[5] + '0000' + d.slice(2, 5)
    : d[5] === '3' ? d.slice(0, 3) + '00000' + d.slice(3, 5)
    : d[5] === '4' ? d.slice(0, 4) + '00000' + d[4]
    : d.slice(0, 5) + '0000' + d[5];
  // The check digit the UPC-E carries is the UPC-A's.
  return ns + body + code.slice(-1);
}

const GS1_FIXED_LEN: Record<string, number> = { '01': 14, '02': 14, '11': 6, '13': 6, '15': 6, '17': 6 };

function parseGs1(raw: string): { lookup: string; qty?: number; price?: number } | null {
  const c = raw.replace(/^\](?:C1|E0|E4|Q3)/, '');
  if (!c.includes('\x1d') && !/^01\d{14}/.test(c)) return null;
  let i = 0;
  let lookup = '';
  let qty: number | undefined;
  let price: number | undefined;
  while (i < c.length) {
    if (c[i] === '\x1d') {
      i++;
      continue;
    }
    const ai2 = c.slice(i, i + 2);
    const ai3 = c.slice(i, i + 3);
    if (ai2 === '01' && /^\d{14}/.test(c.slice(i + 2, i + 16))) {
      const gtin14 = c.slice(i + 2, i + 16);
      lookup = gtin14.startsWith('0') ? gtin14.slice(1) : gtin14;
      i += 16;
    } else if ((ai3 === '310' || ai3 === '392') && /^\d{7}$/.test(c.slice(i + 3, i + 10))) {
      const scaleDec = Number(c[i + 3]);
      const val = Number(c.slice(i + 4, i + 10)) / 10 ** scaleDec;
      if (ai3 === '310') qty = Math.round(val * 1000) / 1000;
      else price = val;
      i += 10;
    } else if (GS1_FIXED_LEN[ai2] !== undefined) {
      i += 2 + GS1_FIXED_LEN[ai2];
    } else {
      const gs = c.indexOf('\x1d', i);
      if (gs < 0) break;
      i = gs + 1;
    }
  }
  if (!lookup) return null;
  return { lookup, ...(qty !== undefined ? { qty } : {}), ...(price !== undefined ? { price } : {}) };
}

function matchScaleRule(c: string, rule: ScaleBarcodeRule, dp: number, forceVerify?: boolean): { lookup: string; qty?: number; price?: number } | null {
  let target = c;
  if (rule.format === 'ean13') {
    if (!/^\d{13}$/.test(target)) return null;
  } else {
    if (/^0\d{12}$/.test(target) && !rule.prefixes.some((p) => p.length >= 2 && target.startsWith(p))) {
      target = target.slice(1);
    }
    if (!/^\d{12}$/.test(target)) return null;
  }
  if (!rule.prefixes.some((p) => target.startsWith(p))) return null;
  if ((forceVerify ?? rule.verifyCheckDigit) && !isValidGtinCheckDigit(target)) return null;
  const lookup = target.slice(rule.pluStart, rule.pluStart + rule.pluLength);
  const embedded = Number(target.slice(rule.valueStart, rule.valueStart + rule.valueLength));
  if (!lookup || Number.isNaN(embedded)) return null;
  if (rule.kind === 'price') {
    const divisor = rule.divisor ?? 10 ** dp;
    return { lookup, price: embedded / divisor };
  }
  const divisor = rule.divisor ?? (rule.kind === 'weight_kg' ? 1000 : rule.kind === 'weight_lb' ? 100 : 1);
  return { lookup, qty: Math.round((embedded / divisor) * 1000) / 1000 };
}

/** What a scanned code means for the sale: which code to look the product up by, and any weight or price it carries. */
export function decodeScan(
  code: string,
  opts?: { rules?: ScaleBarcodeRule[]; decimals?: number; verifyCheckDigit?: boolean },
): { lookup: string; qty?: number; price?: number } {
  const c = code.trim();
  const gs1 = parseGs1(c);
  if (gs1) return gs1;
  const rules = opts?.rules ?? configuredScaleRules ?? DEFAULT_SCALE_RULES;
  const dp = opts?.decimals ?? decimals();
  for (const rule of rules) {
    const matched = matchScaleRule(c, rule, dp, opts?.verifyCheckDigit);
    if (matched) return matched;
  }
  return { lookup: upceToUpca(c) };
}

export function findByCode(
  products: Iterable<Product>,
  code: string,
  opts?: { rules?: ScaleBarcodeRule[]; decimals?: number; verifyCheckDigit?: boolean },
): Product | undefined {
  const trimmed = code.trim();
  const rawKey = gtinKey(upceToUpca(trimmed));
  const decoded = decodeScan(trimmed, opts);
  const key = gtinKey(decoded.lookup);
  let byDecodedGtin: Product | undefined;
  let bySku: Product | undefined;
  for (const p of products) {
    if (p.type === 'variable') continue;
    if (p.gtin) {
      const pKey = gtinKey(p.gtin);
      if (pKey === rawKey) return p;
      if (!byDecodedGtin && pKey === key) byDecodedGtin = p;
    }
    if (!bySku && p.sku && p.sku.toLowerCase() === decoded.lookup.toLowerCase()) bySku = p;
  }
  return byDecodedGtin ?? bySku;
}

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}

interface DetectorCtor {
  new (o: object): Detector;
  getSupportedFormats?: () => Promise<string[]>;
}

export function cameraScanSupported() {
  return 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;
}

/** Scans with the device camera until a code is read or `signal` aborts. */
export async function scanWithCamera(video: HTMLVideoElement, signal: AbortSignal): Promise<string | null> {
  const Ctor = (window as unknown as { BarcodeDetector: DetectorCtor }).BarcodeDetector;
  const wanted = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'qr_code'];
  const supported = Ctor.getSupportedFormats ? await Ctor.getSupportedFormats().catch(() => wanted) : wanted;
  const formats = wanted.filter((f) => supported.includes(f));
  const detector = new Ctor({ formats: formats.length ? formats : wanted });
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
  try {
    video.srcObject = stream;
    await video.play();
    while (!signal.aborted) {
      const codes = await detector.detect(video).catch(() => []);
      if (codes.length) return codes[0].rawValue;
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
  }
}
