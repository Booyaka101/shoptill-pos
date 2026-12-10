import { signal } from '@preact/signals';
import { bytesToBase64, type PrinterError, type PrintTransport } from './types';

let bridgeUrl = '';
const connected = signal(false);
const name = signal<string | null>(null);
const error = signal<PrinterError | null>(null);

function normalizeBridgeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'http://127.0.0.1:9191/print';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://127.0.0.1:${trimmed.replace(/[^0-9]/g, '') || '9191'}/print`;
}

export const bridgeTransport: PrintTransport = {
  id: 'bridge',
  label: 'Local print bridge (localhost)',
  isSupported: () => typeof fetch !== 'undefined',
  async connect(config?: Record<string, unknown>): Promise<boolean> {
    error.value = null;
    const url = normalizeBridgeUrl(String(config?.url ?? ''));
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
        error.value = { code: 'network', message: 'Local print bridge must use 127.0.0.1 or localhost.' };
        return false;
      }
    } catch {
      error.value = { code: 'network', message: 'Invalid bridge URL.' };
      return false;
    }
    bridgeUrl = url;
    connected.value = true;
    name.value = `Local bridge (${new URL(url).host})`;
    return true;
  },
  async resume(): Promise<boolean> {
    return !!bridgeUrl;
  },
  async disconnect(): Promise<void> {
    bridgeUrl = '';
    connected.value = false;
    name.value = null;
  },
  async send(bytes: Uint8Array | number[]): Promise<boolean> {
    if (!bridgeUrl) return false;
    error.value = null;
    try {
      const res = await fetch(bridgeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ encoding: 'base64', data: bytesToBase64(bytes) }),
      });
      if (!res.ok) {
        error.value = { code: 'network', message: `Bridge HTTP ${res.status}` };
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
