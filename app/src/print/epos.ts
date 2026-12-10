import { signal } from '@preact/signals';
import { bytesToHex, type PrinterError, type PrintTransport } from './types';

let endpointUrl = '';
const connected = signal(false);
const name = signal<string | null>(null);
const error = signal<PrinterError | null>(null);

function normalizeEposUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000`;
}

export const eposTransport: PrintTransport = {
  id: 'epos',
  label: 'Epson ePOS-Print (LAN)',
  isSupported: () => typeof fetch !== 'undefined',
  async connect(config?: Record<string, unknown>): Promise<boolean> {
    error.value = null;
    const url = normalizeEposUrl(String(config?.url ?? ''));
    if (!url) {
      error.value = { code: 'network', message: 'Enter the Epson ePOS printer IP or URL.' };
      return false;
    }
    endpointUrl = url;
    connected.value = true;
    name.value = `Epson ePOS (${new URL(url).hostname})`;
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
    const xml =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
      '<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">' +
      `<command>${bytesToHex(bytes)}</command>` +
      '</epos-print></s:Body></s:Envelope>';
    try {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' },
        body: xml,
      });
      if (!res.ok) {
        error.value = { code: 'network', message: `ePOS HTTP ${res.status}` };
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
