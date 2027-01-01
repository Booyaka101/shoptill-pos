import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Receipt } from '../../src/db';

const kvStore = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../src/db', () => ({
  getKv: async (key: string) => kvStore.get(key),
  setKv: async (key: string, val: unknown) => {
    kvStore.set(key, val);
  },
}));
import {
  buildCut,
  buildDrawerKick,
  CODEPAGE_BYTES,
  escposReceipt,
  selectCodepage,
  type ThermalStoreInfo,
} from '../../src/escpos';
import { setCurrency } from '../../src/money';
import { bridgeTransport } from '../../src/print/bridge';
import { eposTransport } from '../../src/print/epos';
import { bitmapToEscPosRaster, RASTER_WIDTH } from '../../src/print/raster';
import {
  activeTransport,
  activeTransportId,
  getTransport,
  listTransports,
  registerTransport,
  sendViaActiveTransport,
  setActiveTransport,
} from '../../src/print/registry';
import type { PrintTransport } from '../../src/print/types';
import { webBluetoothTransport } from '../../src/print/webbluetooth';
import { webPrntTransport } from '../../src/print/webprnt';
import { webSerialTransport } from '../../src/print/webserial';

const usd = { code: 'USD', symbol: '$', position: 'left' as const, thousand_separator: ',', decimal_separator: '.', decimals: 2 };

const sampleReceipt: Receipt = {
  client_id: 'print-test-1',
  number: '2001',
  date: 1_700_000_000_000,
  lines: [{ name: 'Café Latte', qty: 1, unit: 4.5, total: 4.5, discount: 0, sku: 'LATTE', meta: '' }],
  subtotal: 4.5,
  discount: 0,
  coupons: [],
  taxes: [],
  tax: 0,
  total: 4.5,
  prices_include_tax: false,
  payments: [{ method: 'cash', label: 'Cash', amount: 4.5 }],
  customer: '',
  email: '',
  note: '',
  register: 'Front',
  cashier: 'Sam',
  refunded: 0,
};

const sampleStore: ThermalStoreInfo = {
  name: 'ShopTill',
  address: ['1 Main St'],
  footer: 'Thanks',
  show_sku: false,
  width: '80',
};

beforeEach(() => {
  kvStore.clear();
  setCurrency(usd);
  setActiveTransport('webusb');
});

afterEach(async () => {
  await Promise.allSettled([
    eposTransport.disconnect(),
    webPrntTransport.disconnect(),
    bridgeTransport.disconnect(),
    webSerialTransport.disconnect(),
    webBluetoothTransport.disconnect(),
  ]);
  setActiveTransport('webusb');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('raster command framing', () => {
  it('defines 58mm and 80mm dot widths and packs 1bpp GS v 0 rows MSB-first', () => {
    expect(RASTER_WIDTH).toEqual({ '58': 384, '80': 576 });

    // 16px wide (2 bytes per row) by 2px tall.
    // Row 0: pixel 0 dark, pixels 1-7 white, pixel 8 white, pixel 9 dark -> 0x80, 0x40
    // Row 1: all dark -> 0xff, 0xff
    const widthPx = 16;
    const heightPx = 2;
    const rgba = new Uint8ClampedArray(widthPx * heightPx * 4).fill(255);
    const setDark = (x: number, y: number, r = 0, g = 0, b = 0, a = 255) => {
      const i = (y * widthPx + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = a;
    };
    setDark(0, 0);
    setDark(9, 0);
    for (let x = 0; x < widthPx; x++) setDark(x, 1);

    const bytes = bitmapToEscPosRaster(rgba, widthPx, heightPx);
    expect(bytes.slice(0, 8)).toEqual([0x1d, 0x76, 0x30, 0x00, 2, 0, 2, 0]);
    expect(bytes.slice(8)).toEqual([0x80, 0x40, 0xff, 0xff]);
  });

  it('treats transparent pixels as white and slices images taller than 256 rows into bands', () => {
    const widthPx = 8;
    const heightPx = 300;
    const rgba = new Uint8ClampedArray(widthPx * heightPx * 4);
    // Keep alpha = 0 (transparent dark RGB 0,0,0,0 -> should remain white bit 0).
    // Band 1 height 256 (0x00, 0x01), Band 2 height 44 (44, 0).
    const bytes = bitmapToEscPosRaster(rgba, widthPx, heightPx);
    const band1Len = 8 + 256;
    const band2Len = 8 + 44;
    expect(bytes).toHaveLength(band1Len + band2Len);
    expect(bytes.slice(0, 8)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, 0, 1]);
    expect(bytes.slice(band1Len, band1Len + 8)).toEqual([0x1d, 0x76, 0x30, 0x00, 1, 0, 44, 0]);
    expect(bytes.slice(8, band1Len).every((b) => b === 0)).toBe(true);
  });
});

describe('codepages, drawer kick, and cutter modes', () => {
  it('emits ESC t codepage bytes matching hardware tables', () => {
    expect(CODEPAGE_BYTES).toEqual({
      cp437: 0,
      cp850: 2,
      cp858: 19,
      cp866: 17,
      cp1251: 73,
      cp1252: 16,
      wpc1256: 22,
    });
    expect(selectCodepage('cp437')).toEqual([0x1b, 0x74, 0]);
    expect(selectCodepage('cp1252')).toEqual([0x1b, 0x74, 16]);
    expect(selectCodepage('wpc1256')).toEqual([0x1b, 0x74, 22]);
  });

  it('builds pin2, pin5, both, and none drawer kicks', () => {
    expect(buildDrawerKick('none')).toEqual([]);
    expect(buildDrawerKick('pin2')).toEqual([0x1b, 0x70, 0, 25, 250]);
    expect(buildDrawerKick('pin5')).toEqual([0x1b, 0x70, 1, 25, 250]);
    expect(buildDrawerKick('both')).toEqual([0x1b, 0x70, 0, 25, 250, 0x1b, 0x70, 1, 25, 250]);
  });

  it('builds partial, full, and none cutter sequences', () => {
    expect(buildCut('none')).toEqual([]);
    expect(buildCut('partial')).toEqual([0x1d, 0x56, 66, 0]);
    expect(buildCut('full')).toEqual([0x1d, 0x56, 65, 0]);
  });

  it('applies codepage selection, feedLines, and full cutter in escposReceipt()', () => {
    const stream = escposReceipt(
      sampleReceipt,
      { ...sampleStore, footer: 'Save €5' },
      { codepage: 'cp858', cutter: 'full', feedLines: 5 },
    );
    // ESC t 19 emitted after ESC @
    expect(stream.slice(0, 5)).toEqual([0x1b, 0x40, 0x1b, 0x74, 19]);
    // Euro sign emitted as native CP858 byte (0xd5) when codepage is cp858.
    expect(stream).toContain(0xd5);
    // Ends with ESC d 5 + GS V 65 0
    expect(stream.slice(-7)).toEqual([0x1b, 0x64, 5, 0x1d, 0x56, 65, 0]);
  });
});

describe('PrintTransport registry and LAN/browser transport implementations', () => {
  it('registers all built-in transports and handles sendViaActiveTransport error when disconnected', async () => {
    const ids = listTransports().map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining(['webusb', 'webserial', 'webbluetooth', 'epos', 'webprnt', 'bridge']));
    expect(getTransport('epos')).toBe(eposTransport);

    expect(await sendViaActiveTransport([0x1b, 0x40])).toBe(false);

    const sent: number[][] = [];
    const custom: PrintTransport = {
      id: 'epos',
      label: 'Mock ePOS',
      isSupported: () => true,
      connect: async () => true,
      resume: async () => true,
      disconnect: async () => {},
      send: async (bytes) => {
        sent.push(Array.from(bytes));
        return true;
      },
      status: () => ({ connected: true, name: 'Mock', error: null }),
    };
    try {
      registerTransport(custom);
      setActiveTransport('epos');
      expect(activeTransportId.value).toBe('epos');
      expect(activeTransport()).toBe(custom);
      expect(await sendViaActiveTransport([0x1b, 0x40])).toBe(true);
      expect(sent).toEqual([[0x1b, 0x40]]);
    } finally {
      registerTransport(eposTransport);
    }
  });

  it('handles Epson ePOS URL normalization, SOAP envelope, and HTTP failures', async () => {
    expect(await eposTransport.connect({ url: '' })).toBe(false);
    expect(eposTransport.status().error?.code).toBe('network');

    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 200 }).mockResolvedValueOnce({ ok: false, status: 503 });
    vi.stubGlobal('fetch', fetchMock);

    expect(await eposTransport.connect({ url: '192.168.1.50' })).toBe(true);
    expect(eposTransport.status().name).toBe('Epson ePOS (192.168.1.50)');
    expect(await eposTransport.send([0x1b, 0x40])).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('https://192.168.1.50/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000');
    expect(fetchMock.mock.calls[0][1].body).toContain('<command>1b40</command>');

    expect(await eposTransport.send([0x1b, 0x40])).toBe(false);
    expect(eposTransport.status().error).toEqual({ code: 'network', message: 'ePOS HTTP 503' });
  });

  it('handles Star WebPRNT XML base64 wrapping and HTTP error states', async () => {
    expect(await webPrntTransport.connect({ url: '  ' })).toBe(false);
    expect(webPrntTransport.status().error?.code).toBe('network');

    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 200 }).mockRejectedValueOnce(new Error('ETIMEDOUT'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await webPrntTransport.connect({ url: '10.0.0.12' })).toBe(true);
    expect(await webPrntTransport.send([0x1b, 0x40])).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('https://10.0.0.12/StarWebPRNT/SendMessage');
    expect(fetchMock.mock.calls[0][1].body).toContain('<raw>G0A=</raw>');

    expect(await webPrntTransport.send([0x1b, 0x40])).toBe(false);
    expect(webPrntTransport.status().error).toEqual({ code: 'network', message: 'ETIMEDOUT' });
  });

  it('restricts local print bridge to localhost/127.0.0.1 and posts base64 JSON', async () => {
    expect(await bridgeTransport.connect({ url: 'http://evil.example/print' })).toBe(false);
    expect(bridgeTransport.status().error?.code).toBe('network');

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    expect(await bridgeTransport.connect({ url: '9292' })).toBe(true);
    expect(await bridgeTransport.send([0x1b, 0x40])).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:9292/print', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ encoding: 'base64', data: 'G0A=' }),
    });
  });

  it('accepts config.endpoint alias, persists LAN/bridge endpoints for resume(), clears on disconnect(), and rejects non-loopback bridge URLs on resume', async () => {
    expect(await eposTransport.connect({ endpoint: '192.168.1.50' })).toBe(true);
    expect(kvStore.get('printUrl:epos')).toBe('https://192.168.1.50/cgi-bin/epos/service.cgi?devid=local_printer&timeout=10000');

    expect(await webPrntTransport.connect({ endpoint: 'http://192.168.1.60' })).toBe(true);
    expect(kvStore.get('printUrl:webprnt')).toBe('http://192.168.1.60/StarWebPRNT/SendMessage');

    expect(await bridgeTransport.connect({ endpoint: 'http://127.0.0.1:9191/print' })).toBe(true);
    expect(kvStore.get('printUrl:bridge')).toBe('http://127.0.0.1:9191/print');

    // Simulate reload: fresh module instances resume from persisted IndexedDB endpoints.
    vi.resetModules();
    const eposReload = (await import('../../src/print/epos')).eposTransport;
    const webPrntReload = (await import('../../src/print/webprnt')).webPrntTransport;
    const bridgeReload = (await import('../../src/print/bridge')).bridgeTransport;
    expect(await eposReload.resume()).toBe(true);
    expect(eposReload.status()).toMatchObject({ connected: true, name: 'Epson ePOS (192.168.1.50)' });
    expect(await webPrntReload.resume()).toBe(true);
    expect(webPrntReload.status()).toMatchObject({ connected: true, name: 'Star WebPRNT (192.168.1.60)' });
    expect(await bridgeReload.resume()).toBe(true);
    expect(bridgeReload.status()).toMatchObject({ connected: true, name: 'Local bridge (127.0.0.1:9191)' });

    // Disconnect clears persisted URL so next reload stays disconnected.
    await eposReload.disconnect();
    expect(kvStore.get('printUrl:epos')).toBe('');
    vi.resetModules();
    const eposAfterDisconnect = (await import('../../src/print/epos')).eposTransport;
    expect(await eposAfterDisconnect.resume()).toBe(false);
    expect(eposAfterDisconnect.status().connected).toBe(false);

    // Invalid or non-loopback persisted bridge URL fails closed on resume().
    kvStore.set('printUrl:bridge', 'http://evil.example:9191/print');
    vi.resetModules();
    const bridgeTampered = (await import('../../src/print/bridge')).bridgeTransport;
    expect(await bridgeTampered.resume()).toBe(false);
    expect(bridgeTampered.status().connected).toBe(false);
  });

  it('handles WebSerial unsupported, driver_locked, permission_denied, and chunked write', async () => {
    vi.stubGlobal('navigator', {});
    expect(webSerialTransport.isSupported()).toBe(false);
    expect(await webSerialTransport.connect()).toBe(false);
    expect(webSerialTransport.status().error?.code).toBe('unsupported');

    const write = vi.fn().mockResolvedValue(undefined);
    const releaseLock = vi.fn();
    const port = {
      open: vi.fn().mockRejectedValueOnce(new Error('Port in use')).mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      getInfo: () => ({ usbVendorId: 0x04b8 }),
      writable: { getWriter: () => ({ write, releaseLock }) },
    };
    const requestPort = vi
      .fn()
      .mockResolvedValueOnce(port)
      .mockRejectedValueOnce(new Error('User denied'))
      .mockResolvedValueOnce(port);
    vi.stubGlobal('navigator', { serial: { requestPort, getPorts: async () => [port] } });

    expect(await webSerialTransport.connect()).toBe(false);
    expect(webSerialTransport.status().error?.code).toBe('driver_locked');

    expect(await webSerialTransport.connect()).toBe(false);
    expect(webSerialTransport.status().error?.code).toBe('permission_denied');

    expect(await webSerialTransport.connect({ baudRate: 115200 })).toBe(true);
    expect(port.open).toHaveBeenLastCalledWith({ baudRate: 115200 });
    expect(webSerialTransport.status().name).toBe('Serial (4b8)');
    expect(await webSerialTransport.send(new Uint8Array([1, 2, 3]))).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it('handles WebBluetooth unsupported, no writable characteristic, and 128-byte GATT chunking', async () => {
    vi.stubGlobal('navigator', {});
    expect(webBluetoothTransport.isSupported()).toBe(false);
    expect(await webBluetoothTransport.connect()).toBe(false);
    expect(webBluetoothTransport.status().error?.code).toBe('unsupported');

    const writeValueWithoutResponse = vi.fn().mockResolvedValue(undefined);
    const disconnect = vi.fn();
    const emptyCharDevice = {
      name: 'NoChar',
      gatt: {
        connect: async () => ({ getPrimaryServices: async () => [{ getCharacteristics: async () => [{ properties: {} }] }] }),
        disconnect,
      },
    };
    const validDevice = {
      name: 'BLE-Printer',
      gatt: {
        connect: async () => ({
          getPrimaryServices: async () => [
            { getCharacteristics: async () => [{ properties: { writeWithoutResponse: true }, writeValueWithoutResponse }] },
          ],
        }),
        disconnect,
      },
    };
    const requestDevice = vi.fn().mockResolvedValueOnce(emptyCharDevice).mockResolvedValueOnce(validDevice);
    vi.stubGlobal('navigator', { bluetooth: { requestDevice } });

    expect(await webBluetoothTransport.connect()).toBe(false);
    expect(webBluetoothTransport.status().error?.code).toBe('no_endpoint');
    expect(disconnect).toHaveBeenCalledTimes(1);

    expect(await webBluetoothTransport.connect()).toBe(true);
    expect(webBluetoothTransport.status().name).toBe('BLE-Printer');
    expect(await webBluetoothTransport.send(new Uint8Array(300).fill(0x41))).toBe(true);
    expect(writeValueWithoutResponse).toHaveBeenCalledTimes(3);
  });
});
