// The search: the colour forms that hold the image exactly, the row filters, and the deflate stream of the winner.
import { deflateRawSync, deflateSync } from 'node:zlib';
import { adler32, filterRow, writePng } from './png.ts';
import { deflateRaw, zlibOf } from './deflate.ts';

export type Form = { ct: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null; palette: boolean };

/** The colour forms that hold the image exactly. */
export function formsOf(rgba: Uint8Array): Form[] {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (counts.size <= 256) counts.set(u32[i], (counts.get(u32[i]) ?? 0) + 1);
  }
  const forms: Form[] = [];
  // A palette, unless the image is opaque grey (grey samples are its palette already). Written unfiltered (the screen
  // shows filters never pay on palette indices here), its order changes only tRNS: transparent entries first, then by count.
  if (counts.size <= 256 && !(grey && opaque)) {
    const cols = [...counts.entries()].map(([w, c]) => ({ w, c, r: w & 255, g: (w >>> 8) & 255, b: (w >>> 16) & 255, a: w >>> 24 }));
    const lum = (x: { r: number; g: number; b: number }) => 299 * x.r + 587 * x.g + 114 * x.b;
    for (const order of ['count']) {
      const e = [...cols].sort((x, y) => {
        const tx = x.a === 255 ? 1 : 0;
        const ty = y.a === 255 ? 1 : 0;
        if (tx !== ty) return tx - ty;
        if (order === 'lum') return lum(x) - lum(y) || x.w - y.w;
        return y.c - x.c || x.w - y.w;
      });
      const index = new Map(e.map((c, i) => [c.w, i]));
      const plte = new Uint8Array(e.length * 3);
      let nt = 0;
      e.forEach((c, i) => {
        plte[i * 3] = c.r;
        plte[i * 3 + 1] = c.g;
        plte[i * 3 + 2] = c.b;
        if (c.a !== 255) nt = i + 1;
      });
      const trns = nt === 0 ? null : Uint8Array.from(e.slice(0, nt), (c) => c.a);
      const idx = new Uint8Array(n);
      for (let i = 0; i < n; i++) idx[i] = index.get(u32[i])!;
      forms.push({ ct: 3, bpp: 1, samples: idx, plte, trns, palette: true });
    }
    if (!grey) return forms;
  }
  const ct = grey ? (opaque ? 0 : 4) : opaque ? 2 : 6;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  let samples = rgba;
  if (ct !== 6) {
    samples = new Uint8Array(n * ch);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
      samples[s] = rgba[d];
      if (ct === 4) samples[s + 1] = rgba[d + 3];
      else if (ct === 2) {
        samples[s + 1] = rgba[d + 1];
        samples[s + 2] = rgba[d + 2];
      }
    }
  }
  forms.push({ ct, bpp: ch, samples, plte: null, trns: null, palette: false });
  return forms;
}

/** The zlib level, and the bytes before a row, by which brute force weighs that row's five filters. */
const BRUTE_LEVEL = 4;
const BRUTE_CONTEXT = 32768;

/**
 * The filtered data, each row behind its filter byte: a fixed filter (0 to 4) for every row, or per row the one with
 * the least sum of absolute values ('minsum') or the one zlib writes in the fewest bytes after the data before it ('brute').
 */
export function filtered(f: Form, width: number, height: number, choice: number | string): Uint8Array {
  const stride = width * f.bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(stride + 1);
    r[0] = t;
    return r;
  });
  // 'brute70': brute force with the unfiltered row's bytes weighed at 0.7, which keeps rows unfiltered where the
  // image repeats across rows (a filter row by row breaks those repeats for the rows after it).
  const zeroWeight = choice === 'brute70' ? 0.7 : 1;
  for (let y = 0; y < height; y++) {
    const cur = f.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : f.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, f.bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      const r = trial[t];
      filterRow(t, cur, prev, f.bpp, r.subarray(1));
      let cost = 0;
      if (choice === 'minsum') for (let x = 1; x <= stride; x++) cost += r[x] < 128 ? r[x] : 256 - r[x];
      else {
        cost = deflateRawSync(r, before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (t === 0) cost *= zeroWeight;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

export type Settings = { iterations: number; depth: number; dump?: (raw: Uint8Array, ct: number) => void };
export const DEFAULTS: Settings = { iterations: 4, depth: 512 };

/** The smallest PNG this entry finds for the image. */
export function squeeze(rgba: Uint8Array, width: number, height: number, set: Settings = DEFAULTS): Uint8Array {
  // Screen every form and filter choice by zlib, then write the winner with the optimal-parsing deflate.
  let best: { f: Form; raw: Uint8Array; bytes: number } | null = null;
  for (const f of formsOf(rgba)) {
    // On these screenshots only two choices ever win (measured over 24 drawn images): every row unfiltered, or
    // brute force; zlib at level 6 ranks them as level 9 does.
    const choices: (number | string)[] = f.palette ? [0] : [0, 'brute', 'brute70'];
    for (const c of choices) {
      const raw = filtered(f, width, height, c);
      const bytes = deflateSync(raw, { level: 6, memLevel: 9 }).length + (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);
      if (best === null || bytes < best.bytes) best = { f, raw, bytes };
    }
  }
  const { f, raw } = best!;
  set.dump?.(raw, f.ct);
  const z = zlibOf(deflateRaw(raw, { iterations: set.iterations, maxChain: set.depth, nice: 258, maxBlocks: 30 }), adler32(raw));
  return writePng(width, height, f.ct, f.plte, f.trns, z);
}

/** A plain PNG of the image (RGBA, Paeth, zlib 9): the fallback should the squeezed one not decode back exactly. */
export function plainPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const f: Form = { ct: 6, bpp: 4, samples: rgba, plte: null, trns: null, palette: false };
  return writePng(width, height, 6, null, null, new Uint8Array(deflateSync(filtered(f, width, height, 4), { level: 9 })));
}

