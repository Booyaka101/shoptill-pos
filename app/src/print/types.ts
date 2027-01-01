import { signal } from '@preact/signals';
import { getKv, setKv } from '../db';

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
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname === '/' && !parsed.search && !parsed.hash) {
        return `${parsed.origin}${defaultPath}`;
      }
    } catch {
      return trimmed;
    }
    return trimmed;
  }
  const host = options?.formatHost ? options.formatHost(trimmed) : trimmed;
  return `${defaultProtocol}://${host}${defaultPath}`;
}

export function resolveConfigUrl(config?: Record<string, unknown>): string {
  return String(config?.url ?? config?.endpoint ?? '');
}

const endpointKvKey = (id: PrintTransportId) => `printUrl:${id}`;

export async function saveTransportEndpoint(id: PrintTransportId, url: string): Promise<void> {
  try {
    await setKv(endpointKvKey(id), url);
  } catch {
    // Ignore storage failures in environments without IndexedDB.
  }
}

export async function loadTransportEndpoint(id: PrintTransportId): Promise<string> {
  try {
    const saved = await getKv<string>(endpointKvKey(id));
    return typeof saved === 'string' ? saved : '';
  } catch {
    return '';
  }
}

export interface HttpTransportSpec {
  id: PrintTransportId;
  label: string;
  errorPrefix: string;
  resolveUrl(raw: string): string | PrinterError;
  formatName(parsed: URL): string;
  buildRequest(bytes: Uint8Array | number[]): { headers: Record<string, string>; body: string };
}

/** Shared lifecycle for HTTP receipt transports (ePOS, WebPRNT, LocalBridge) with endpoint persistence. */
export function createHttpTransport(spec: HttpTransportSpec): PrintTransport {
  let activeUrl = '';
  const connected = signal(false);
  const name = signal<string | null>(null);
  const error = signal<PrinterError | null>(null);

  const applyUrl = (raw: string): string | PrinterError => {
    const resolved = spec.resolveUrl(raw);
    if (typeof resolved !== 'string') return resolved;
    try {
      const parsed = new URL(resolved);
      activeUrl = resolved;
      connected.value = true;
      name.value = spec.formatName(parsed);
      return resolved;
    } catch {
      return { code: 'network', message: `Invalid ${spec.errorPrefix} URL.` };
    }
  };

  return {
    id: spec.id,
    label: spec.label,
    isSupported: () => typeof fetch !== 'undefined',
    async connect(config?: Record<string, unknown>): Promise<boolean> {
      error.value = null;
      const result = applyUrl(resolveConfigUrl(config));
      if (typeof result !== 'string') {
        error.value = result;
        return false;
      }
      await saveTransportEndpoint(spec.id, result);
      return true;
    },
    async resume(): Promise<boolean> {
      if (activeUrl) {
        connected.value = true;
        return true;
      }
      const saved = await loadTransportEndpoint(spec.id);
      if (!saved) return false;
      return typeof applyUrl(saved) === 'string';
    },
    async disconnect(): Promise<void> {
      activeUrl = '';
      connected.value = false;
      name.value = null;
      await saveTransportEndpoint(spec.id, '');
    },
    async send(bytes: Uint8Array | number[]): Promise<boolean> {
      if (!activeUrl) return false;
      error.value = null;
      try {
        const req = spec.buildRequest(bytes);
        const res = await fetch(activeUrl, {
          method: 'POST',
          headers: req.headers,
          body: req.body,
        });
        if (!res.ok) {
          error.value = { code: 'network', message: `${spec.errorPrefix} HTTP ${res.status}` };
          return false;
        }
        return true;
      } catch (err) {
        error.value = { code: 'network', message: err instanceof Error ? err.message : String(err) };
        return false;
      }
    },
    status: () => ({ connected: connected.value, name: name.value, error: error.value }),
  };
}

export function bytesToBase64(bytes: Uint8Array | number[]): string {
  const data = toUint8Array(bytes);
  let bin = '';
  for (let i = 0; i < data.length; i++) bin += String.fromCharCode(data[i]);
  return btoa(bin);
}
