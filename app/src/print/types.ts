export type PrintTransportId = 'webusb' | 'webserial' | 'webbluetooth' | 'epos' | 'webprnt' | 'bridge';

export type PrinterErrorCode = 'driver_locked' | 'no_endpoint' | 'permission_denied' | 'unsupported' | 'network' | 'unknown';

export interface PrinterError {
  code: PrinterErrorCode;
  message: string;
}

export interface PrinterDescriptor {
  vendorId?: number;
  productId?: number;
  serialNumber?: string;
}

export interface TransportStatus {
  connected: boolean;
  name: string | null;
  error: PrinterError | null;
}

export type EscPosCodepage = 'cp437' | 'cp850' | 'cp858' | 'cp866' | 'cp1251' | 'cp1252' | 'wpc1256';
export type DrawerPin = 'pin2' | 'pin5' | 'both' | 'none';
export type CutterMode = 'partial' | 'full' | 'none';
export type PrintRenderMode = 'text' | 'raster';

export interface PrintOptions {
  codepage?: EscPosCodepage;
  drawerPin?: DrawerPin;
  cutter?: CutterMode;
  feedLines?: number;
  renderMode?: PrintRenderMode;
  width?: '80' | '58' | 'a4';
  rtl?: boolean;
}

export interface ThermalStoreInfo {
  name: string;
  address?: string[];
  phone?: string;
  header?: string;
  tax_number?: string;
  logo?: string;
  footer?: string;
  show_sku?: boolean;
  width?: '80' | '58' | 'a4';
}

export interface PrintTransport {
  readonly id: PrintTransportId;
  readonly label: string;
  isSupported(): boolean;
  connect(config?: Record<string, unknown>): Promise<boolean>;
  resume(): Promise<boolean>;
  disconnect(): Promise<void>;
  send(bytes: Uint8Array | number[]): Promise<boolean>;
  status(): TransportStatus;
}

export function toUint8Array(bytes: Uint8Array | number[]): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

export function chunkBytes(bytes: Uint8Array | number[], chunkSize: number): Uint8Array[] {
  const data = toUint8Array(bytes);
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < data.length; i += chunkSize) {
    chunks.push(data.slice(i, i + chunkSize));
  }
  return chunks;
}

export function bytesToHex(bytes: Uint8Array | number[]): string {
  const data = toUint8Array(bytes);
  let out = '';
  for (let i = 0; i < data.length; i++) out += data[i].toString(16).padStart(2, '0');
  return out;
}

export function normalizeTransportUrl(
  rawUrl: string,
  defaultPath: string,
  defaultProtocol = 'https',
  options?: { emptyFallback?: string; formatHost?: (trimmed: string) => string },
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return options?.emptyFallback ?? '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const host = options?.formatHost ? options.formatHost(trimmed) : trimmed;
  return `${defaultProtocol}://${host}${defaultPath}`;
}

export function bytesToBase64(bytes: Uint8Array | number[]): string {
  const data = toUint8Array(bytes);
  let bin = '';
  for (let i = 0; i < data.length; i++) bin += String.fromCharCode(data[i]);
  return btoa(bin);
}
