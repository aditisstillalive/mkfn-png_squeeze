// PNG reading and writing: just what this entry needs. The input is a stored PNG (colour type 6, bit depth 8); the
// output holds only IHDR, PLTE, tRNS, IDAT and IEND, bit depth 8, no interlace.
import { inflateSync } from 'node:zlib';

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

export function crc32(b: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

export function adler32(b: Uint8Array): number {
  let a = 1;
  let s = 0;
  for (let i = 0; i < b.length; ) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) {
      a += b[i];
      s += a;
    }
    a %= 65521;
    s %= 65521;
  }
  return ((s << 16) | a) >>> 0;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decodes a PNG of bit depth 8, not interlaced, to RGBA. */
export function decodeToRgba(file: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let p = 8;
  let width = 0;
  let height = 0;
  let ct = 6;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (p + 8 <= file.length) {
    const len = dv.getUint32(p);
    const type = String.fromCharCode(file[p + 4], file[p + 5], file[p + 6], file[p + 7]);
    const data = file.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(p + 8);
      height = dv.getUint32(p + 12);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG (bit depth or interlace)');
      ct = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const ch = CHANNELS[ct];
  const stride = width * ch;
  const raw = new Uint8Array(inflateSync(Buffer.concat(idat)));
  const s = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? s[o + x - ch] : 0;
      const b = y > 0 ? s[o + x - stride] : 0;
      const c = y > 0 && x >= ch ? s[o + x - stride - ch] : 0;
      const v = raw[src + x];
      s[o + x] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >> 1) : v + paeth(a, b, c)) & 0xff;
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const d = i * 4;
    if (ct === 6) {
      rgba[d] = s[d];
      rgba[d + 1] = s[d + 1];
      rgba[d + 2] = s[d + 2];
      rgba[d + 3] = s[d + 3];
    } else if (ct === 2) {
      rgba[d] = s[i * 3];
      rgba[d + 1] = s[i * 3 + 1];
      rgba[d + 2] = s[i * 3 + 2];
      rgba[d + 3] = 255;
      if (trns && trns[1] === rgba[d] && trns[3] === rgba[d + 1] && trns[5] === rgba[d + 2]) rgba[d + 3] = 0;
    } else if (ct === 0) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = s[i];
      rgba[d + 3] = trns && trns[1] === s[i] ? 0 : 255;
    } else if (ct === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = s[i * 2];
      rgba[d + 3] = s[i * 2 + 1];
    } else {
      const k = s[i];
      rgba[d] = plte![k * 3];
      rgba[d + 1] = plte![k * 3 + 1];
      rgba[d + 2] = plte![k * 3 + 2];
      rgba[d + 3] = trns && k < trns.length ? trns[k] : 255;
    }
  }
  return { rgba, width, height };
}

/** One filtered row: `out` gets filter `type` of `cur` given the row above (`prev`, null for the first). */
export function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let x = 0; x < n; x++) out[x] = cur[x] - (x >= bpp ? cur[x - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let x = 0; x < n; x++) out[x] = cur[x] - prev[x];
  } else if (type === 3) {
    for (let x = 0; x < n; x++) out[x] = cur[x] - (((x >= bpp ? cur[x - bpp] : 0) + (prev === null ? 0 : prev[x])) >> 1);
  } else {
    for (let x = 0; x < n; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev === null ? 0 : prev[x];
      const c = prev === null || x < bpp ? 0 : prev[x - bpp];
      out[x] = cur[x] - paeth(a, b, c);
    }
  }
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

/** The PNG bytes: IHDR, then PLTE and tRNS when given, one IDAT holding `zlib`, IEND. */
export function writePng(width: number, height: number, ct: number, plte: Uint8Array | null, trns: Uint8Array | null, zlib: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = ct;
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', zlib), chunk('IEND', new Uint8Array(0)));
  return new Uint8Array(Buffer.concat(parts));
}
