import { signal } from '@preact/signals';
import { chunkBytes, type PrinterError, type PrintTransport } from './types';

const BLE_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
];

interface GattCharacteristicLike {
  properties?: { write?: boolean; writeWithoutResponse?: boolean };
  writeValueWithoutResponse?(value: BufferSource): Promise<void>;
  writeValue(value: BufferSource): Promise<void>;
}

interface BluetoothDeviceLike {
  name?: string;
  gatt?: {
    connected?: boolean;
    connect(): Promise<{
      getPrimaryServices(): Promise<{ getCharacteristics(): Promise<GattCharacteristicLike[]> }[]>;
    }>;
    disconnect(): void;
  };
  addEventListener?(type: string, fn: () => void): void;
}

interface BluetoothNavigator {
  bluetooth?: {
    requestDevice(opts: unknown): Promise<BluetoothDeviceLike>;
  };
}

let btDevice: BluetoothDeviceLike | null = null;
let writeChar: GattCharacteristicLike | null = null;
const connected = signal(false);
const name = signal<string | null>(null);
const error = signal<PrinterError | null>(null);

export const webBluetoothTransport: PrintTransport = {
  id: 'webbluetooth',
  label: 'Bluetooth LE printer',
  isSupported: () => typeof navigator !== 'undefined' && !!(navigator as unknown as BluetoothNavigator).bluetooth,
  async connect(): Promise<boolean> {
    const bt = typeof navigator !== 'undefined' ? (navigator as unknown as BluetoothNavigator).bluetooth : undefined;
    if (!bt) {
      error.value = { code: 'unsupported', message: 'WebBluetooth is not supported in this browser.' };
      return false;
    }
    error.value = null;
    try {
      const picked = await bt.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
      const server = await picked.gatt?.connect();
      if (!server) throw new Error('Could not connect GATT server.');
      const services = await server.getPrimaryServices();
      let found: GattCharacteristicLike | null = null;
      for (const svc of services) {
        const chars = await svc.getCharacteristics();
        const writable = chars.find((c) => c.properties?.writeWithoutResponse || c.properties?.write);
        if (writable) {
          found = writable;
          break;
        }
      }
      if (!found) {
        picked.gatt?.disconnect();
        error.value = { code: 'no_endpoint', message: 'No writable BLE print characteristic found.' };
        return false;
      }
      btDevice = picked;
      writeChar = found;
      connected.value = true;
      name.value = picked.name || 'Bluetooth printer';
      picked.addEventListener?.('gattserverdisconnected', () => {
        connected.value = false;
        writeChar = null;
      });
      return true;
    } catch (err) {
      if (err instanceof Error && err.name === 'NotFoundError') return false;
      error.value = { code: 'permission_denied', message: err instanceof Error ? err.message : String(err) };
      connected.value = false;
      return false;
    }
  },
  async resume(): Promise<boolean> {
    return false;
  },
  async disconnect(): Promise<void> {
    btDevice?.gatt?.disconnect();
    btDevice = null;
    writeChar = null;
    connected.value = false;
    name.value = null;
  },
  async send(bytes: Uint8Array | number[]): Promise<boolean> {
    if (!writeChar || !connected.value) return false;
    try {
      for (const chunk of chunkBytes(bytes, 128)) {
        if (writeChar.properties?.writeWithoutResponse && writeChar.writeValueWithoutResponse) {
          await writeChar.writeValueWithoutResponse(chunk as BufferSource);
        } else {
          await writeChar.writeValue(chunk as BufferSource);
        }
      }
      return true;
    } catch (err) {
      connected.value = false;
      error.value = { code: 'unknown', message: err instanceof Error ? err.message : String(err) };
      return false;
    }
  },
  status: () => ({ connected: connected.value, name: name.value, error: error.value }),
};
