/**
 * Per-device appearance preferences: the accent colour, the tile density and
 * the sale chime. Like kiosk mode these belong to the till, not the cashier,
 * so they persist on the device and survive sign-ins.
 */
import { signal, effect } from '@preact/signals';
import { setScannerLayout, type ScannerLayout } from './barcode';
import { getKv, setKv } from './db';
import { setActiveTransport, type CutterMode, type DrawerPin, type EscPosCodepage, type PrintRenderMode, type PrintTransportId } from './print';

export type Accent = 'terracotta' | 'forest' | 'ochre' | 'crimson' | 'graphite';
export const ACCENTS: Accent[] = ['terracotta', 'forest', 'ochre', 'crimson', 'graphite'];

const LEGACY_ACCENT_MAP: Record<string, Accent> = {
  cyan: 'terracotta',
  violet: 'terracotta',
  magenta: 'crimson',
  amber: 'ochre',
  blue: 'graphite',
};

function normalizeAccent(value: string | undefined): Accent | null {
  if (!value) return null;
  if (ACCENTS.includes(value as Accent)) return value as Accent;
  return LEGACY_ACCENT_MAP[value] ?? 'terracotta';
}

export const accent = signal<Accent>('terracotta');
/** The shop's own hex colour, which wins over the preset when set. */
export const accentCustom = signal<string | null>(null);
export const density = signal<'comfortable' | 'compact'>('comfortable');
/** Larger text for staff who read the till at arm's length or through glasses. */
export const textSize = signal<'standard' | 'large'>('standard');
/** A true-black dark theme, for OLED counters: deeper blacks, less glow in a dim shop. */
export const trueBlack = signal(false);
/** Solid panels instead of glass, for older screens and wall-mounted tablets. */
export const solid = signal(false);
export const sounds = signal(true);
/** A short buzz on the phone when an item lands on the sale. */
export const haptics = signal(true);
/** The sale panel's width in px, dragged by the cashier. Null is the 400px default. */
export const cartWidth = signal<number | null>(null);

// -- Printer and scanner preferences (per device) --
export const printTransport = signal<PrintTransportId>('webusb');
export const printEndpoint = signal<string>('');
export const printRenderMode = signal<PrintRenderMode>('text');
export const printCodepage = signal<EscPosCodepage>('cp437');
export const printDrawerPin = signal<DrawerPin>('pin2');
export const printCutter = signal<CutterMode>('partial');
export const printFeedLines = signal<number>(3);
export const autoPrint = signal<boolean>(false);
export const scannerLayout = signal<ScannerLayout>('auto');

export let prefsReady: Promise<void> = Promise.resolve();

export function startPrefs(): Promise<void> {
  // Restore first: the effects below must not write the defaults over a
  // device's saved choices before IndexedDB has answered.
  prefsReady = Promise.all([
    getKv<Accent>('accent'),
    getKv<string | null>('accentCustom'),
    getKv<typeof density.value>('density'),
    getKv<boolean>('sounds'),
    getKv<typeof textSize.value>('textSize'),
    getKv<boolean>('trueBlack'),
    getKv<boolean>('solid'),
    getKv<boolean>('haptics'),
    getKv<number | null>('cartWidth'),
    getKv<PrintTransportId>('printTransport'),
    getKv<string>('printEndpoint'),
    getKv<PrintRenderMode>('printRenderMode'),
    getKv<EscPosCodepage>('printCodepage'),
    getKv<DrawerPin>('printDrawerPin'),
    getKv<CutterMode>('printCutter'),
    getKv<number>('printFeedLines'),
    getKv<boolean>('autoPrint'),
    getKv<ScannerLayout>('scannerLayout'),
  ])
    .then(([a, custom, d, s, t, b, o, h, w, pt, pe, prm, pcp, pdp, pcut, pfl, ap, sl]) => {
      const normalized = normalizeAccent(a);
      if (normalized) accent.value = normalized;
      if (typeof custom === 'string' && /^#[0-9a-f]{6}$/i.test(custom)) accentCustom.value = custom;
      if (d) density.value = d;
      if (s !== undefined) sounds.value = s;
      if (t) textSize.value = t;
      if (b !== undefined) trueBlack.value = b;
      if (o !== undefined) solid.value = o;
      if (h !== undefined) haptics.value = h;
      // A window smaller than when the width was chosen gives the products their room back without inverting below 320px.
      if (typeof w === 'number') cartWidth.value = Math.round(Math.min(Math.max(w, 320), Math.max(320, window.innerWidth - 340)));
      if (pt) {
        printTransport.value = pt;
        setActiveTransport(pt);
      }
      if (typeof pe === 'string') printEndpoint.value = pe;
      if (prm) printRenderMode.value = prm;
      if (pcp) printCodepage.value = pcp;
      if (pdp) printDrawerPin.value = pdp;
      if (pcut) printCutter.value = pcut;
      if (typeof pfl === 'number') printFeedLines.value = pfl;
      if (ap !== undefined) autoPrint.value = ap;
      if (sl) {
        scannerLayout.value = sl;
        setScannerLayout(sl);
      }
      restored = true;
    })
    .catch(() => {
      restored = true;
    });

  effect(() => {
    // A custom colour rides as its own variable and wins over whichever preset is selected.
    document.documentElement.dataset.accent = accentCustom.value ? 'custom' : accent.value;
    document.documentElement.style.setProperty('--accent-custom', accentCustom.value ?? '');
    if (restored) void setKv('accent', accent.value);
    if (restored) void setKv('accentCustom', accentCustom.value);
  });
  effect(() => {
    document.documentElement.dataset.density = density.value;
    if (restored) void setKv('density', density.value);
  });
  effect(() => {
    document.documentElement.dataset.text = textSize.value;
    if (restored) void setKv('textSize', textSize.value);
  });
  effect(() => {
    document.documentElement.dataset.black = String(trueBlack.value);
    if (restored) void setKv('trueBlack', trueBlack.value);
  });
  effect(() => {
    document.documentElement.dataset.solid = String(solid.value);
    if (restored) void setKv('solid', solid.value);
  });
  effect(() => {
    if (restored) void setKv('sounds', sounds.value);
  });
  effect(() => {
    if (restored) void setKv('haptics', haptics.value);
  });
  effect(() => {
    const w = cartWidth.value;
    // The empty string clears the inline property, so the stylesheet default answers.
    document.documentElement.style.setProperty('--cart-w', w ? `${w}px` : '');
    if (restored) void setKv('cartWidth', w);
  });
  effect(() => {
    setActiveTransport(printTransport.value);
    if (restored) void setKv('printTransport', printTransport.value);
  });
  effect(() => {
    if (restored) void setKv('printEndpoint', printEndpoint.value);
  });
  effect(() => {
    if (restored) void setKv('printRenderMode', printRenderMode.value);
  });
  effect(() => {
    if (restored) void setKv('printCodepage', printCodepage.value);
  });
  effect(() => {
    if (restored) void setKv('printDrawerPin', printDrawerPin.value);
  });
  effect(() => {
    if (restored) void setKv('printCutter', printCutter.value);
  });
  effect(() => {
    if (restored) void setKv('printFeedLines', printFeedLines.value);
  });
  effect(() => {
    if (restored) void setKv('autoPrint', autoPrint.value);
  });
  effect(() => {
    setScannerLayout(scannerLayout.value);
    if (restored) void setKv('scannerLayout', scannerLayout.value);
  });
  return prefsReady;
}

let restored = false;
