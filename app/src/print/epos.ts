import { bytesToHex, createHttpTransport, normalizeTransportUrl } from './types';

export const eposTransport = createHttpTransport({
  id: 'epos',
  label: 'Epson ePOS-Print (LAN)',
  errorPrefix: 'ePOS',
  resolveUrl(raw) {
    const url = normalizeTransportUrl(raw, '/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000');
    return url || { code: 'network', message: 'Enter the Epson ePOS printer IP or URL.' };
  },
  formatName: (parsed) => `Epson ePOS (${parsed.hostname})`,
  buildRequest: (bytes) => ({
    headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: '""' },
    body:
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
      '<epos-print xmlns="http://www.epson-pos.com/schemas/2011/03/epos-print">' +
      `<command>${bytesToHex(bytes)}</command>` +
      '</epos-print></s:Body></s:Envelope>',
  }),
});
