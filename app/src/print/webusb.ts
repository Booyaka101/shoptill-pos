import { signal } from '@preact/signals';
import { getKv, setKv } from '../db';
import { chunkBytes, type PrinterDescriptor, type PrinterError, type PrintTransport } from './types';

declare global {
  interface USBEndpoint {
    endpointNumber: number;
    direction: 'in' | 'out';
    type: 'bulk' | 'interrupt' | 'isochronous';
  }
  interface USBAlternateInterface {
    alternateSetting?: number;
    interfaceClass: number;
    endpoints: USBEndpoint[];
  }
  interface USBInterface {
    interfaceNumber: number;
    alternates: USBAlternateInterface[];
  }
  interface USBConfiguration {
    interfaces: USBInterface[];
  }
  interface USBDevice {
    opened?: boolean;
    productName?: string;
    vendorId?: number;
    productId?: number;
    serialNumber?: string;
    configuration: USBConfiguration | null;
    open(): Promise<void>;
    close?(): Promise<void>;
    selectConfiguration(n: number): Promise<void>;
    claimInterface(n: number): Promise<void>;
    selectAlternateInterface?(interfaceNumber: number, alternateSetting: number): Promise<void>;
    transferOut(endpoint: number, data: BufferSource): Promise<unknown>;
  }
  interface USBConnectionEvent extends Event {
    device: USBDevice;
  }
  interface USB {
    requestDevice(opts: { filters: { classCode?: number }[] }): Promise<USBDevice>;
    getDevices(): Promise<USBDevice[]>;
    addEventListener(t: 'connect' | 'disconnect', f: (e: USBConnectionEvent) => void): void;
  }
  interface Navigator {
    usb?: USB;
  }
}

export const webUsbError = signal<PrinterError | null>(null);
export const webUsbState = {
  connected: signal(false),
  name: signal<string | null>(null),
};

let device: USBDevice | null = null;
let endpoint: USBEndpoint | null = null;
let interfaceNumber = -1;
let alternateSetting = 0;
let listenersAttached = false;

function resetTransport(clearDevice = true) {
  if (clearDevice) device = null;
  endpoint = null;
  interfaceNumber = -1;
  alternateSetting = 0;
  webUsbState.connected.value = false;
  webUsbState.name.value = null;
}

function descriptorFor(d: USBDevice): PrinterDescriptor {
  return {
    ...(d.vendorId !== undefined ? { vendorId: d.vendorId } : {}),
    ...(d.productId !== undefined ? { productId: d.productId } : {}),
    ...(d.serialNumber !== undefined ? { serialNumber: d.serialNumber } : {}),
  };
}

function matchesDescriptor(d: USBDevice, saved: PrinterDescriptor): boolean {
  if (saved.serialNumber && d.serialNumber !== saved.serialNumber) return false;
  if (saved.vendorId !== undefined && d.vendorId !== saved.vendorId) return false;
  if (saved.productId !== undefined && d.productId !== saved.productId) return false;
  return saved.vendorId !== undefined || saved.productId !== undefined || !!saved.serialNumber;
}

function classifyUsbError(err: unknown, stage: 'open' | 'claim'): PrinterError {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const lower = `${name} ${msg}`.toLowerCase();
  if (stage === 'claim' || name === 'NetworkError' || lower.includes('driver') || lower.includes('claim')) {
    return { code: 'driver_locked', message: msg || 'The OS driver holds an exclusive lock on the USB printer interface.' };
  }
  if (name === 'SecurityError' || name === 'NotAllowedError' || lower.includes('access denied') || lower.includes('permission')) {
    return { code: 'permission_denied', message: msg || 'USB permission was denied.' };
  }
  return { code: 'unknown', message: msg || 'Could not open USB printer.' };
}

function findInterface(d: USBDevice): number {
  const ifaces = d.configuration?.interfaces ?? [];
  for (const preferredClass of [7, null] as const) {
    for (const iface of ifaces) {
      for (const alt of iface.alternates) {
        if (preferredClass !== null && alt.interfaceClass !== preferredClass) continue;
        const ep = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
        if (ep) {
          endpoint = ep;
          interfaceNumber = iface.interfaceNumber;
          alternateSetting = alt.alternateSetting ?? 0;
          return interfaceNumber;
        }
      }
    }
  }
  return -1;
}

async function openDevice(): Promise<boolean> {
  if (!device) return false;
  webUsbError.value = null;
  endpoint = null;
  interfaceNumber = -1;
  alternateSetting = 0;
  let stage: 'open' | 'claim' = 'open';
  try {
    await device.open();
    if (device.configuration === null) await device.selectConfiguration(1);
    const ifaceNum = findInterface(device);
    if (ifaceNum < 0 || !endpoint) {
      resetTransport(true);
      webUsbError.value = { code: 'no_endpoint', message: 'No bulk output endpoint found on this USB device.' };
      return false;
    }
    stage = 'claim';
    await device.claimInterface(ifaceNum);
    if (alternateSetting > 0 && device.selectAlternateInterface) {
      await device.selectAlternateInterface(ifaceNum, alternateSetting);
    }
    webUsbState.connected.value = true;
    webUsbState.name.value = device.productName || 'USB printer';
    return true;
  } catch (err) {
    resetTransport(true);
    webUsbError.value = classifyUsbError(err, stage);
    return false;
  }
}

function ensureListeners() {
  if (listenersAttached || typeof navigator === 'undefined' || !navigator.usb?.addEventListener) return;
  listenersAttached = true;
  navigator.usb.addEventListener('connect', async (e) => {
    if (device) return;
    const candidate = (e as USBConnectionEvent).device;
    const saved = await getKv<PrinterDescriptor>('printer').catch(() => undefined);
    if (saved && !matchesDescriptor(candidate, saved)) return;
    device = candidate;
    await openDevice();
  });
  navigator.usb.addEventListener('disconnect', (e) => {
    if (device && (e as USBConnectionEvent).device === device) resetTransport(true);
  });
}

ensureListeners();

export const webUsbTransport: PrintTransport = {
  id: 'webusb',
  label: 'USB printer (WebUSB)',
  isSupported: () => typeof navigator !== 'undefined' && !!navigator.usb,
  async connect(): Promise<boolean> {
    ensureListeners();
    if (typeof navigator === 'undefined' || !navigator.usb) {
      webUsbError.value = { code: 'unsupported', message: 'WebUSB is not supported in this browser.' };
      return false;
    }
    webUsbError.value = null;
    let picked: USBDevice | null = null;
    try {
      picked = await navigator.usb.requestDevice({ filters: [{ classCode: 7 }] });
    } catch {
      try {
        picked = await navigator.usb.requestDevice({ filters: [] });
      } catch {
        return false;
      }
    }
    resetTransport(false);
    device = picked;
    const ok = await openDevice();
    if (ok) await setKv('printer', descriptorFor(picked)).catch(() => {});
    return ok;
  },
  async resume(): Promise<boolean> {
    ensureListeners();
    if (typeof navigator === 'undefined' || !navigator.usb) return false;
    try {
      const saved = await getKv<PrinterDescriptor>('printer').catch(() => undefined);
      const devices = await navigator.usb.getDevices();
      const prior = saved ? devices.find((d) => matchesDescriptor(d, saved)) : devices[0];
      if (prior) {
        device = prior;
        return await openDevice();
      }
    } catch {
      // Ignore permission rejection on silent resume.
    }
    return false;
  },
  async disconnect(): Promise<void> {
    try {
      await device?.close?.();
    } catch {
      // Ignore close failures on already unplugged devices.
    }
    resetTransport(true);
  },
  async send(bytes: Uint8Array | number[]): Promise<boolean> {
    if (!device || !webUsbState.connected.value) return false;
    try {
      if (device.opened === false && !(await openDevice())) return false;
      if (!endpoint) return false;
      for (const chunk of chunkBytes(bytes, 4096)) {
        await device.transferOut(endpoint.endpointNumber, chunk as BufferSource);
      }
      return true;
    } catch {
      webUsbState.connected.value = false;
      return false;
    }
  },
  status: () => ({
    connected: webUsbState.connected.value,
    name: webUsbState.name.value,
    error: webUsbError.value,
  }),
};
