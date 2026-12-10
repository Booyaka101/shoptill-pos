import { signal } from '@preact/signals';
import { bridgeTransport } from './bridge';
import { eposTransport } from './epos';
import type { PrintTransport, PrintTransportId } from './types';
import { webBluetoothTransport } from './webbluetooth';
import { webPrntTransport } from './webprnt';
import { webSerialTransport } from './webserial';
import { webUsbTransport } from './webusb';

const transports = new Map<PrintTransportId, PrintTransport>();

export function registerTransport(transport: PrintTransport): void {
  transports.set(transport.id, transport);
}

for (const builtin of [
  webUsbTransport,
  webSerialTransport,
  webBluetoothTransport,
  eposTransport,
  webPrntTransport,
  bridgeTransport,
]) {
  registerTransport(builtin);
}

export const activeTransportId = signal<PrintTransportId>('webusb');

export function getTransport(id: PrintTransportId): PrintTransport | undefined {
  return transports.get(id);
}

export function listTransports(): PrintTransport[] {
  return [...transports.values()];
}

export function activeTransport(): PrintTransport {
  return transports.get(activeTransportId.value) ?? webUsbTransport;
}

export function setActiveTransport(id: PrintTransportId): void {
  if (transports.has(id)) activeTransportId.value = id;
}

export async function sendViaActiveTransport(bytes: Uint8Array | number[]): Promise<boolean> {
  return await activeTransport().send(bytes);
}
