/**
 * Zero-dependency Byte-mode QR Code encoder (ISO/IEC 18004 Versions 1 to 6, ECC L/M),
 * generating boolean matrices, strict-CSP-safe SVG strings, and Epson GS ( k commands.
 */

export type QrEcc = 'L' | 'M';

interface VersionSpec {
  version: number;
  size: number;
  align: number[];
  L: { blocks: number; dataPerBlock: number; ecPerBlock: number };
  M: { blocks: number; dataPerBlock: number; ecPerBlock: number };
}

const VERSIONS: VersionSpec[] = [
  { version: 1, size: 21, align: [], L: { blocks: 1, dataPerBlock: 19, ecPerBlock: 7 }, M: { blocks: 1, dataPerBlock: 16, ecPerBlock: 10 } },
  { version: 2, size: 25, align: [6, 18], L: { blocks: 1, dataPerBlock: 34, ecPerBlock: 10 }, M: { blocks: 1, dataPerBlock: 28, ecPerBlock: 16 } },
  { version: 3, size: 29, align: [6, 22], L: { blocks: 1, dataPerBlock: 55, ecPerBlock: 15 }, M: { blocks: 1, dataPerBlock: 44, ecPerBlock: 26 } },
  { version: 4, size: 33, align: [6, 26], L: { blocks: 1, dataPerBlock: 80, ecPerBlock: 20 }, M: { blocks: 2, dataPerBlock: 32, ecPerBlock: 18 } },
  { version: 5, size: 37, align: [6, 30], L: { blocks: 1, dataPerBlock: 108, ecPerBlock: 26 }, M: { blocks: 2, dataPerBlock: 43, ecPerBlock: 24 } },
  { version: 6, size: 41, align: [6, 34], L: { blocks: 2, dataPerBlock: 68, ecPerBlock: 18 }, M: { blocks: 4, dataPerBlock: 27, ecPerBlock: 16 } },
];

// GF(256) log/exp tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function utf8Bytes(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function pickVersion(byteLen: number, ecc: QrEcc): { spec: VersionSpec; ecc: QrEcc } {
  for (const v of VERSIONS) {
    const cap = v[ecc].blocks * v[ecc].dataPerBlock - 2; // 4-bit mode + 8-bit count + 4-bit terminator = 2 bytes overhead
    if (byteLen <= cap) return { spec: v, ecc };
  }
  if (ecc === 'M') {
    const v6L = VERSIONS[VERSIONS.length - 1];
    if (byteLen <= v6L.L.blocks * v6L.L.dataPerBlock - 2) return { spec: v6L, ecc: 'L' };
  }
  throw new RangeError(`QR payload too long (${byteLen} bytes) for Version 1-6`);
}

function encodeCodewords(payload: Uint8Array, spec: VersionSpec, ecc: QrEcc): Uint8Array {
  const cfg = spec[ecc];
  const totalData = cfg.blocks * cfg.dataPerBlock;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  const maxBits = totalData * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(totalData);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) data[i >> 3] |= 1 << (7 - (i & 7));
  }
  let padByte = 0xec;
  for (let i = bits.length >> 3; i < totalData; i++) {
    data[i] = padByte;
    padByte = padByte === 0xec ? 0x11 : 0xec;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < cfg.blocks; b++) {
    const slice = data.subarray(b * cfg.dataPerBlock, (b + 1) * cfg.dataPerBlock);
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, cfg.ecPerBlock));
  }

  const out = new Uint8Array(totalData + cfg.blocks * cfg.ecPerBlock);
  let pos = 0;
  for (let i = 0; i < cfg.dataPerBlock; i++) {
    for (let b = 0; b < cfg.blocks; b++) out[pos++] = dataBlocks[b][i];
  }
  for (let i = 0; i < cfg.ecPerBlock; i++) {
    for (let b = 0; b < cfg.blocks; b++) out[pos++] = ecBlocks[b][i];
  }
  return out;
}

function makeGrid(size: number): { modules: boolean[][]; fixed: boolean[][] } {
  return {
    modules: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
    fixed: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
  };
}

function placeFinder(modules: boolean[][], fixed: boolean[][], top: number, left: number) {
  const size = modules.length;
  for (let r = -1; r <= 7; r++) {
    for (let c = -1; c <= 7; c++) {
      const rr = top + r;
      const cc = left + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const on =
        r >= 0 &&
        r <= 6 &&
        c >= 0 &&
        c <= 6 &&
        (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
      modules[rr][cc] = on;
      fixed[rr][cc] = true;
    }
  }
}

function placeAlignment(modules: boolean[][], fixed: boolean[][], cr: number, cc: number) {
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      if (fixed[cr + r][cc + c]) return;
    }
  }
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      modules[cr + r][cc + c] = Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0);
      fixed[cr + r][cc + c] = true;
    }
  }
}

function formatBits(ecc: QrEcc, mask: number): number {
  const eccBits = ecc === 'L' ? 0b01 : 0b00;
  const data = (eccBits << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function writeFormat(modules: boolean[][], fixed: boolean[][], ecc: QrEcc, mask: number) {
  const size = modules.length;
  const bits = formatBits(ecc, mask);
  for (let i = 0; i < 15; i++) {
    const bit = ((bits >> i) & 1) === 1;
    // Vertical + top-right
    if (i < 6) modules[i][8] = bit;
    else if (i < 8) modules[i + 1][8] = bit;
    else modules[size - 15 + i][8] = bit;
    // Horizontal + bottom-left
    if (i < 8) modules[8][size - 1 - i] = bit;
    else if (i < 9) modules[8][15 - i] = bit;
    else modules[8][14 - i] = bit;
  }
  fixed[size - 8][8] = true;
  modules[size - 8][8] = true;
}

function reserveFormat(fixed: boolean[][]) {
  const size = fixed.length;
  for (let i = 0; i < 9; i++) {
    fixed[i][8] = true;
    fixed[8][i] = true;
  }
  for (let i = 0; i < 8; i++) {
    fixed[size - 1 - i][8] = true;
    fixed[8][size - 1 - i] = true;
  }
}

const MASK_FNS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let runH = 1;
    let runV = 1;
    for (let c = 1; c < n; c++) {
      if (m[r][c] === m[r][c - 1]) runH++;
      else {
        if (runH >= 5) score += runH - 2;
        runH = 1;
      }
      if (m[c][r] === m[c - 1][r]) runV++;
      else {
        if (runV >= 5) score += runV - 2;
        runV = 1;
      }
    }
    if (runH >= 5) score += runH - 2;
    if (runV >= 5) score += runV - 2;
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
    }
  }
  return score;
}

/** Encodes `text` into a QR code boolean matrix (true = dark module). */
export function encodeQrMatrix(text: string, ecc: QrEcc = 'M'): boolean[][] {
  const bytes = utf8Bytes(text);
  const picked = pickVersion(bytes.length, ecc);
  const { spec } = picked;
  const codewords = encodeCodewords(bytes, spec, picked.ecc);
  const size = spec.size;

  const { modules: base, fixed } = makeGrid(size);
  placeFinder(base, fixed, 0, 0);
  placeFinder(base, fixed, 0, size - 7);
  placeFinder(base, fixed, size - 7, 0);
  for (let i = 8; i < size - 8; i++) {
    base[6][i] = i % 2 === 0;
    fixed[6][i] = true;
    base[i][6] = i % 2 === 0;
    fixed[i][6] = true;
  }
  for (const r of spec.align) {
    for (const c of spec.align) placeAlignment(base, fixed, r, c);
  }
  reserveFormat(fixed);

  // Place data bits once into unmasked grid, then evaluate masks.
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let up = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (fixed[r][c]) continue;
        const bit = bitIdx < totalBits ? ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1 : false;
        base[r][c] = bit;
        bitIdx++;
      }
    }
    up = !up;
  }

  let bestMatrix: boolean[][] | null = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < MASK_FNS.length; mask++) {
    const fn = MASK_FNS[mask];
    const candidate = base.map((row, r) => row.map((v, c) => (fixed[r][c] ? v : fn(r, c) ? !v : v)));
    writeFormat(candidate, fixed, picked.ecc, mask);
    const s = penalty(candidate);
    if (s < bestScore) {
      bestScore = s;
      bestMatrix = candidate;
    }
  }
  return bestMatrix!;
}

/** Renders a QR code as a crisp, zero-inline-style SVG string. */
export function qrToSvg(text: string, size = 160, ecc: QrEcc = 'M'): string {
  const matrix = encodeQrMatrix(text, ecc);
  const quiet = 2;
  const total = matrix.length + quiet * 2;
  const parts: string[] = [];
  for (let r = 0; r < matrix.length; r++) {
    for (let c = 0; c < matrix.length; c++) {
      if (matrix[r][c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" role="img" aria-label="QR code"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${parts.join('')}" fill="#000000"/></svg>`;
}

/**
 * Generates native Epson ESC/POS `GS ( k` QR commands:
 * 165 (Model 2), 167 (module size), 169 (ECC L/M), 180 (store data), 181 (print symbol).
 */
export function escposQr(text: string, moduleSize = 4, ecc: QrEcc = 'M'): Uint8Array {
  const data = utf8Bytes(text);
  const mod = Math.max(1, Math.min(16, Math.round(moduleSize)));
  const eccByte = ecc === 'L' ? 48 : 49;
  const len = data.length + 3;
  const pL = len & 0xff;
  const pH = (len >> 8) & 0xff;
  const out = [
    0x1d, 0x28, 0x6b, 4, 0, 0x31, 0x41, 50, 0, // Function 165: Model 2
    0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x43, mod, // Function 167: Module size
    0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x45, eccByte, // Function 169: ECC level
    0x1d, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30, // Function 180: Store data
    ...data,
    0x1d, 0x28, 0x6b, 3, 0, 0x31, 0x51, 0x30, // Function 181: Print symbol
  ];
  return new Uint8Array(out);
}
