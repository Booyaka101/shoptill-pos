import { signal } from '@preact/signals';
import { chunkBytes, type PrinterError, type PrintTransport } from './types';

interface SerialPortLike {
  open(opts: { baudRate: number }): Promise<void>;
  close(): Promise<void>;
  writable: WritableStream<Uint8Array> | null;
  getInfo?: () => { usbVendorId?: number; usbProductId?: number };
}

interface SerialNavigator {
  serial?: {
    requestPort(opts?: unknown): Promise<SerialPortLike>;
    getPorts(): Promise<SerialPortLike[]>;
  };
}

let port: SerialPortLike | null = null;
const connected = signal(false);
const name = signal<string | null>(null);
const error = signal<PrinterError | null>(null);

async function openSerial(candidate: SerialPortLike, baudRate = 9600): Promise<boolean> {
  error.value = null;
  try {
    await candidate.open({ baudRate });
    port = candidate;
    connected.value = true;
    const info = candidate.getInfo?.();
    name.value = info?.usbVendorId ? `Serial (${info.usbVendorId.toString(16)})` : 'Serial printer';
    return true;
  } catch (err) {
    connected.value = false;
    name.value = null;
    error.value = { code: 'driver_locked', message: err instanceof Error ? err.message : String(err) };
    return false;
  }
}

export const webSerialTransport: PrintTransport = {
  id: 'webserial',
  label: 'Serial / COM printer (WebSerial)',
  isSupported: () => typeof navigator !== 'undefined' && !!(navigator as unknown as SerialNavigator).serial,
  async connect(config?: Record<string, unknown>): Promise<boolean> {
    const serial = typeof navigator !== 'undefined' ? (navigator as unknown as SerialNavigator).serial : undefined;
    if (!serial) {
      error.value = { code: 'unsupported', message: 'WebSerial is not supported in this browser.' };
      return false;
    }
    try {
      const picked = await serial.requestPort();
      const baud = typeof config?.baudRate === 'number' ? config.baudRate : 9600;
      return await openSerial(picked, baud);
    } catch (err) {
      if (err instanceof Error && err.name === 'NotFoundError') return false;
      error.value = { code: 'permission_denied', message: err instanceof Error ? err.message : String(err) };
      return false;
    }
  },
  async resume(): Promise<boolean> {
    const serial = typeof navigator !== 'undefined' ? (navigator as unknown as SerialNavigator).serial : undefined;
    if (!serial) return false;
    try {
      const ports = await serial.getPorts();
      if (!ports.length) return false;
      return await openSerial(ports[0]);
    } catch {
      return false;
    }
  },
  async disconnect(): Promise<void> {
    try {
      await port?.close();
    } catch {
      // Ignore close failures.
    }
    port = null;
    connected.value = false;
    name.value = null;
  },
  async send(bytes: Uint8Array | number[]): Promise<boolean> {
    if (!port?.writable || !connected.value) return false;
    const writer = port.writable.getWriter();
    try {
      for (const chunk of chunkBytes(bytes, 4096)) {
        await writer.write(chunk);
      }
      return true;
    } catch (err) {
      connected.value = false;
      error.value = { code: 'unknown', message: err instanceof Error ? err.message : String(err) };
      return false;
    } finally {
      writer.releaseLock();
    }
  },
  status: () => ({ connected: connected.value, name: name.value, error: error.value }),
};
