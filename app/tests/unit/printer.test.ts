import { afterEach, describe, expect, it, vi } from 'vitest';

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
});
