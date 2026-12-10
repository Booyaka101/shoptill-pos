import { signal } from '@preact/signals';
import { bytesToBase64, type PrinterError, type PrintTransport } from './types';

let endpointUrl = '';
const connected = signal(false);
const name = signal<string | null>(null);
const error = signal<PrinterError | null>(null);

function normalizeWebPrntUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}/StarWebPRNT/SendMessage`;
}

export const webPrntTransport: PrintTransport = {
  id: 'webprnt',
  label: 'Star WebPRNT (LAN)',
  isSupported: () => typeof fetch !== 'undefined',
  async connect(config?: Record<string, unknown>): Promise<boolean> {
    error.value = null;
    const url = normalizeWebPrntUrl(String(config?.url ?? ''));
    if (!url) {
      error.value = { code: 'network', message: 'Enter the Star WebPRNT printer IP or URL.' };
      return false;
    }
    endpointUrl = url;
    connected.value = true;
    name.value = `Star WebPRNT (${new URL(url).hostname})`;
    return true;
  },
  async resume(): Promise<boolean> {
    return !!endpointUrl;
  },
  async disconnect(): Promise<void> {
    endpointUrl = '';
    connected.value = false;
    name.value = null;
  },
  async send(bytes: Uint8Array | number[]): Promise<boolean> {
    if (!endpointUrl) return false;
    error.value = null;
    const body = `<StarWebPrintData xmlns="http://www.star-m.jp" xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><request><raw>${bytesToBase64(bytes)}</raw></request></StarWebPrintData>`;
    try {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8' },
        body,
      });
      if (!res.ok) {
        error.value = { code: 'network', message: `WebPRNT HTTP ${res.status}` };
        return false;
      }
      return true;
    } catch (err) {
      error.value = { code: 'network', message: err instanceof Error ? err.message : String(err) };
      return false;
    }
  },
  status: () => ({ connected: connected.value, name: name.value, error: error.value }),
};
