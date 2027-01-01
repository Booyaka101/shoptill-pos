import { bytesToBase64, createHttpTransport, normalizeTransportUrl } from './types';

function normalizeBridgeUrl(raw: string): string {
  return normalizeTransportUrl(raw, '/print', 'http', {
    emptyFallback: 'http://127.0.0.1:9191/print',
    formatHost: (v) => `127.0.0.1:${v.replace(/[^0-9]/g, '') || '9191'}`,
  });
}

export const bridgeTransport = createHttpTransport({
  id: 'bridge',
  label: 'Local print bridge (localhost)',
  errorPrefix: 'Bridge',
  resolveUrl(raw) {
    const url = normalizeBridgeUrl(raw);
    try {
      const parsed = new URL(url);
      if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
        return { code: 'network', message: 'Local print bridge must use 127.0.0.1 or localhost.' };
      }
      return url;
    } catch {
      return { code: 'network', message: 'Invalid bridge URL.' };
    }
  },
  formatName: (parsed) => `Local bridge (${parsed.host})`,
  buildRequest: (bytes) => ({
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ encoding: 'base64', data: bytesToBase64(bytes) }),
  }),
});
