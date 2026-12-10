import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const kvMocks = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
}));
vi.mock('../../src/db', () => ({
  getKv: async (key: string) => kvMocks.store.get(key),
  setKv: async (key: string, val: unknown) => { kvMocks.store.set(key, val); },
}));

function setupUsb(usb: Record<string, unknown>) {
  const listeners = new Map<string, (e: unknown) => void>();
  vi.stubGlobal('navigator', {
    usb: {
      addEventListener: (t: string, fn: (e: unknown) => void) => listeners.set(t, fn),
      ...usb,
    },
  });
  return listeners;
}

beforeEach(() => kvMocks.store.clear());
afterEach(() => vi.unstubAllGlobals());

describe('WebUSB printer transport', () => {
  it('falls back to unfiltered picker when class-7 yields nothing, scans alternates, and chunks >4KB writes', async () => {
    vi.resetModules();
    const calls: unknown[] = [];
    const chunks: number[] = [];
    const device = {
      opened: true,
      productName: 'Star Vendor Printer',
      configuration: {
        interfaces: [
          {
            interfaceNumber: 2,
            alternates: [
              { alternateSetting: 0, interfaceClass: 0xff, endpoints: [] },
              {
                alternateSetting: 1,
                interfaceClass: 0xff,
                endpoints: [{ endpointNumber: 3, direction: 'out', type: 'bulk' }],
              },
            ],
          },
        ],
      },
      open: vi.fn().mockResolvedValue(undefined),
      selectConfiguration: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockResolvedValue(undefined),
      selectAlternateInterface: vi.fn().mockResolvedValue(undefined),
      transferOut: vi.fn(async (_ep: number, data: Uint8Array) => {
        chunks.push(data.byteLength);
      }),
    };
    const requestDevice = vi.fn(async (opts: { filters: unknown[] }) => {
      calls.push(opts);
      if (opts.filters.length) throw new Error('No class-7 device');
      return device;
    });
    setupUsb({ requestDevice });

    const { connectPrinter, printBytes, printer } = await import('../../src/escpos');
    expect(await connectPrinter()).toBe(true);
    expect(calls).toEqual([{ filters: [{ classCode: 7 }] }, { filters: [] }]);
    expect(device.claimInterface).toHaveBeenCalledWith(2);
    expect(device.selectAlternateInterface).toHaveBeenCalledWith(2, 1);
    expect(printer.connected.value).toBe(true);
    expect(printer.name.value).toBe('Star Vendor Printer');

    expect(await printBytes(new Array(5000).fill(0x41))).toBe(true);
    expect(device.transferOut).toHaveBeenCalledWith(3, expect.any(Uint8Array));
    expect(chunks).toEqual([4096, 904]);
  });

  it('resets interface state on openDevice error and ignores disconnect for unrelated devices', async () => {
    vi.resetModules();
    const failDevice = {
      productName: 'Locked Printer',
      configuration: {
        interfaces: [
          {
            interfaceNumber: 4,
            alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 9, direction: 'out', type: 'bulk' }] }],
          },
        ],
      },
      open: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockRejectedValue(new Error('Driver locked')),
    };
    const okDevice = {
      opened: true,
      productName: 'Good Printer',
      configuration: {
        interfaces: [
          {
            interfaceNumber: 0,
            alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 2, direction: 'out', type: 'bulk' }] }],
          },
        ],
      },
      open: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockResolvedValue(undefined),
      transferOut: vi.fn().mockResolvedValue(undefined),
    };
    const requestDevice = vi.fn().mockResolvedValueOnce(failDevice).mockResolvedValueOnce(okDevice);
    const listeners = setupUsb({ requestDevice });

    const { connectPrinter, printBytes, printer } = await import('../../src/escpos');
    expect(await connectPrinter()).toBe(false);
    expect(printer.connected.value).toBe(false);

    // Second connection must not reuse interface 4 / endpoint 9 from the failed open.
    expect(await connectPrinter()).toBe(true);
    expect(okDevice.claimInterface).toHaveBeenCalledWith(0);
    await printBytes([0x41]);
    expect(okDevice.transferOut).toHaveBeenCalledWith(2, expect.any(Uint8Array));

    // Disconnecting a different USB device keeps the active printer connected.
    listeners.get('disconnect')?.({ device: failDevice });
    expect(printer.connected.value).toBe(true);

    // Disconnecting the active printer resets printer state.
    listeners.get('disconnect')?.({ device: okDevice });
    expect(printer.connected.value).toBe(false);
    expect(printer.name.value).toBeNull();
  });

  it('sets driver_locked, no_endpoint, permission_denied, and unsupported errors on printerError', async () => {
    vi.resetModules();
    vi.stubGlobal('navigator', {});
    const noUsb = await import('../../src/escpos');
    expect(await noUsb.connectPrinter()).toBe(false);
    expect(noUsb.printerError.value?.code).toBe('unsupported');

    vi.resetModules();
    const lockedDevice = {
      productName: 'Windows USB Printer',
      configuration: {
        interfaces: [{ interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk' }] }] }],
      },
      open: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockRejectedValue(Object.assign(new Error('Unable to claim interface'), { name: 'NetworkError' })),
    };
    const noEpDevice = {
      productName: 'HID Device',
      configuration: { interfaces: [{ interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 3, endpoints: [] }] }] },
      open: vi.fn().mockResolvedValue(undefined),
    };
    const deniedDevice = {
      productName: 'Denied Printer',
      configuration: { interfaces: [] },
      open: vi.fn().mockRejectedValue(Object.assign(new Error('Access denied'), { name: 'SecurityError' })),
    };
    const requestDevice = vi.fn()
      .mockResolvedValueOnce(lockedDevice)
      .mockResolvedValueOnce(noEpDevice)
      .mockResolvedValueOnce(deniedDevice);
    setupUsb({ requestDevice });

    const { connectPrinter, printerError } = await import('../../src/escpos');
    expect(await connectPrinter()).toBe(false);
    expect(printerError.value?.code).toBe('driver_locked');

    expect(await connectPrinter()).toBe(false);
    expect(printerError.value?.code).toBe('no_endpoint');

    expect(await connectPrinter()).toBe(false);
    expect(printerError.value?.code).toBe('permission_denied');
  });

  it('matches the saved USB descriptor in resumePrinter() and persists descriptors on connectPrinter()', async () => {
    vi.resetModules();
    const otherDevice = {
      vendorId: 0x1111,
      productId: 0x2222,
      serialNumber: 'OTHER',
      productName: 'Barcode Scanner',
      configuration: {
        interfaces: [{ interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk' }] }] }],
      },
      open: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockResolvedValue(undefined),
    };
    const targetDevice = {
      vendorId: 0x04b8,
      productId: 0x0202,
      serialNumber: 'TM88-001',
      productName: 'Epson TM-T88',
      configuration: {
        interfaces: [{ interfaceNumber: 0, alternates: [{ alternateSetting: 0, interfaceClass: 7, endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk' }] }] }],
      },
      open: vi.fn().mockResolvedValue(undefined),
      claimInterface: vi.fn().mockResolvedValue(undefined),
    };
    const requestDevice = vi.fn().mockResolvedValueOnce(targetDevice);
    const getDevices = vi.fn().mockResolvedValue([otherDevice, targetDevice]);
    setupUsb({ requestDevice, getDevices });

    const mod = await import('../../src/escpos');
    expect(await mod.connectPrinter()).toBe(true);
    expect(kvMocks.store.get('printer')).toEqual({ vendorId: 0x04b8, productId: 0x0202, serialNumber: 'TM88-001' });

    // Simulate reload: reset module and resume from persisted descriptor; picks targetDevice instead of otherDevice.
    vi.resetModules();
    targetDevice.open.mockClear();
    otherDevice.open.mockClear();
    setupUsb({ requestDevice: vi.fn(), getDevices });
    const reloaded = await import('../../src/escpos');
    expect(await reloaded.resumePrinter()).toBe(true);
    expect(otherDevice.open).not.toHaveBeenCalled();
    expect(targetDevice.open).toHaveBeenCalledTimes(1);
    expect(reloaded.printer.name.value).toBe('Epson TM-T88');

    // If saved descriptor matches no attached device, resumePrinter() returns false without claiming the wrong device.
    vi.resetModules();
    kvMocks.store.set('printer', { vendorId: 0x9999, productId: 0x8888, serialNumber: 'MISSING' });
    setupUsb({ requestDevice: vi.fn(), getDevices });
    const unmatched = await import('../../src/escpos');
    expect(await unmatched.resumePrinter()).toBe(false);
    expect(unmatched.printer.connected.value).toBe(false);
  });
});
