import { bytesToBase64, createHttpTransport, normalizeTransportUrl } from './types';

export const webPrntTransport = createHttpTransport({
  id: 'webprnt',
  label: 'Star WebPRNT (LAN)',
  errorPrefix: 'WebPRNT',
  resolveUrl(raw) {
    const url = normalizeTransportUrl(raw, '/StarWebPRNT/SendMessage');
    return url || { code: 'network', message: 'Enter the Star WebPRNT printer IP or URL.' };
  },
  formatName: (parsed) => `Star WebPRNT (${parsed.hostname})`,
  buildRequest: (bytes) => ({
    headers: { 'Content-Type': 'text/xml; charset=utf-8' },
    body: `<StarWebPrintData xmlns="http://www.star-m.jp" xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><request><raw>${bytesToBase64(bytes)}</raw></request></StarWebPrintData>`,
  }),
});
