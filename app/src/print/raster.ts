import type { Receipt } from '../db';
import { money } from '../money';
import { shopDateTime } from '../time';
import type { CutterMode, PrintOptions, ThermalStoreInfo } from './types';

export const RASTER_WIDTH = {
  '58': 384,
  '80': 576,
} as const;

const ESC = 0x1b;
const GS = 0x1d;

/**
 * Converts RGBA pixel data into ESC/POS `GS v 0` 1bpp raster commands, sliced into
 * <=256-row bands so thermal printer SRAM buffers never overflow on long receipts.
 */
export function bitmapToEscPosRaster(rgba: Uint8ClampedArray, widthPx: number, heightPx: number, threshold = 140): number[] {
  const bytesPerRow = Math.ceil(widthPx / 8);
  const xL = bytesPerRow & 0xff;
  const xH = (bytesPerRow >> 8) & 0xff;
  const out: number[] = [];

  for (let y0 = 0; y0 < heightPx; y0 += 256) {
    const bandH = Math.min(256, heightPx - y0);
    const yL = bandH & 0xff;
    const yH = (bandH >> 8) & 0xff;
    out.push(GS, 0x76, 0x30, 0x00, xL, xH, yL, yH);
    for (let dy = 0; dy < bandH; dy++) {
      const y = y0 + dy;
      for (let bx = 0; bx < bytesPerRow; bx++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const x = bx * 8 + bit;
          if (x < widthPx) {
            const idx = (y * widthPx + x) * 4;
            const alpha = rgba[idx + 3];
            const luma = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
            if (alpha > 64 && luma < threshold) byte |= 1 << (7 - bit);
          }
        }
        out.push(byte);
      }
    }
  }
  return out;
}

function buildCutBytes(cutter: CutterMode = 'partial'): number[] {
  if (cutter === 'none') return [];
  return cutter === 'full' ? [GS, 0x56, 65, 0] : [GS, 0x56, 66, 0];
}

function createCanvas(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  return { canvas, ctx };
}

/**
 * Renders a receipt onto a 1bpp monochrome Canvas for global Unicode scripts
 * (CJK, Arabic/RTL, Hebrew, Thai, Devanagari) and optional store logos.
 */
export async function rasterizeReceipt(r: Receipt, store: ThermalStoreInfo, opts?: PrintOptions): Promise<number[]> {
  const widthPx = (opts?.width ?? store.width) === '58' ? RASTER_WIDTH['58'] : RASTER_WIDTH['80'];
  const fontScale = widthPx === 384 ? 0.85 : 1;
  const lineH = Math.round(28 * fontScale);
  const pad = 12;
  const rtl = !!opts?.rtl;

  type DrawOp =
    | { kind: 'center'; text: string; size: number; bold?: boolean }
    | { kind: 'row'; left: string; right: string; bold?: boolean; size?: number }
    | { kind: 'text'; text: string; size?: number; bold?: boolean }
    | { kind: 'hr' };

  const ops: DrawOp[] = [{ kind: 'center', text: store.name, size: Math.round(30 * fontScale), bold: true }];
  for (const a of store.address ?? []) ops.push({ kind: 'center', text: a, size: Math.round(20 * fontScale) });
  if (store.phone) ops.push({ kind: 'center', text: store.phone, size: Math.round(20 * fontScale) });
  if (store.header) ops.push({ kind: 'center', text: store.header, size: Math.round(20 * fontScale) });
  if (store.tax_number) ops.push({ kind: 'center', text: `Tax no. ${store.tax_number}`, size: Math.round(20 * fontScale) });
  ops.push({ kind: 'hr' });
  ops.push({ kind: 'text', text: shopDateTime(r.date / 1000) });
  ops.push({ kind: 'row', left: r.number ? `Order ${r.number}` : 'Receipt', right: `${r.register} - ${r.cashier}` });
  ops.push({ kind: 'hr' });

  for (const l of r.lines) {
    ops.push({ kind: 'row', left: `${l.qty} x ${l.name}`, right: money(l.total) });
    const sub = [l.meta, store.show_sku && l.sku ? l.sku : ''].filter(Boolean).join(' · ');
    if (sub) ops.push({ kind: 'text', text: `  ${sub}`, size: Math.round(18 * fontScale) });
    if (l.discount > 0) ops.push({ kind: 'row', left: '  less discount', right: `-${money(l.discount)}` });
  }
  if (!r.gift) {
    ops.push({ kind: 'hr' });
    if (r.subtotal !== r.total) ops.push({ kind: 'row', left: 'Subtotal', right: money(r.subtotal) });
    if (r.discount > 0) ops.push({ kind: 'row', left: 'Discount', right: `-${money(r.discount)}` });
    for (const t of r.taxes) ops.push({ kind: 'row', left: r.prices_include_tax ? `Includes ${t.label}` : t.label, right: money(t.amount) });
    if (r.taxExempt) ops.push({ kind: 'text', text: 'Tax exempt' });
    if (r.delivery) ops.push({ kind: 'row', left: r.delivery.label || 'Delivery', right: money(r.delivery.amount) });
    for (const f of r.fees ?? []) ops.push({ kind: 'row', left: f.label, right: money(f.amount) });
    ops.push({ kind: 'row', left: 'TOTAL', right: money(r.total), bold: true, size: Math.round(28 * fontScale) });
    for (const p of r.payments) {
      ops.push({ kind: 'row', left: p.label, right: money(p.amount) });
      if (p.reference) ops.push({ kind: 'text', text: `  Ref: ${p.reference}`, size: Math.round(18 * fontScale) });
      if (p.tendered !== undefined && p.change !== undefined && p.change > 0) {
        ops.push({ kind: 'row', left: '  tendered', right: money(p.tendered) });
        ops.push({ kind: 'row', left: '  change', right: money(p.change) });
      }
    }
    if (r.owed && r.owed > 0) ops.push({ kind: 'row', left: 'Still owed', right: money(r.owed) });
    if (r.refunded > 0) ops.push({ kind: 'row', left: 'Refunded', right: `-${money(r.refunded)}` });
  }
  if (r.customer) ops.push({ kind: 'row', left: 'Customer', right: r.customer });
  if (r.note) ops.push({ kind: 'text', text: `Note: ${r.note}` });
  if (r.copy) ops.push({ kind: 'center', text: '** COPY **', size: Math.round(22 * fontScale), bold: true });
  if (r.gift) ops.push({ kind: 'center', text: '** GIFT RECEIPT **', size: Math.round(22 * fontScale), bold: true });
  if (store.footer) ops.push({ kind: 'center', text: store.footer, size: Math.round(20 * fontScale) });

  const totalHeight = ops.reduce((h, op) => h + (op.kind === 'hr' ? 14 : Math.max(lineH, (op.size ?? Math.round(22 * fontScale)) + 8)), pad * 2);
  const surface = createCanvas(widthPx, totalHeight);
  if (!surface) return [];
  const { ctx } = surface;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, widthPx, totalHeight);
  ctx.fillStyle = '#000000';
  ctx.textBaseline = 'top';
  if ('direction' in ctx) (ctx as CanvasRenderingContext2D & { direction: string }).direction = rtl ? 'rtl' : 'ltr';

  let y = pad;
  const baseSize = Math.round(22 * fontScale);
  for (const op of ops) {
    if (op.kind === 'hr') {
      ctx.fillRect(pad, y + 6, widthPx - pad * 2, 2);
      y += 14;
      continue;
    }
    const sz = op.size ?? baseSize;
    ctx.font = `${op.bold ? 'bold ' : ''}${sz}px sans-serif`;
    if (op.kind === 'center') {
      ctx.textAlign = 'center';
      ctx.fillText(op.text, widthPx / 2, y, widthPx - pad * 2);
    } else if (op.kind === 'row') {
      ctx.textAlign = rtl ? 'right' : 'left';
      ctx.fillText(op.left, rtl ? widthPx - pad : pad, y, widthPx * 0.65);
      ctx.textAlign = rtl ? 'left' : 'right';
      ctx.fillText(op.right, rtl ? pad : widthPx - pad, y, widthPx * 0.45);
    } else {
      ctx.textAlign = rtl ? 'right' : 'left';
      ctx.fillText(op.text, rtl ? widthPx - pad : pad, y, widthPx - pad * 2);
    }
    y += Math.max(lineH, sz + 8);
  }

  const img = ctx.getImageData(0, 0, widthPx, totalHeight);
  const feed = Math.max(0, Math.min(12, opts?.feedLines ?? 3));
  return [ESC, 0x40, ...bitmapToEscPosRaster(img.data, widthPx, totalHeight), ESC, 0x64, feed, ...buildCutBytes(opts?.cutter)];
}
