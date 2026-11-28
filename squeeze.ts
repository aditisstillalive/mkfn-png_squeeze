// The search: the colour forms that hold the image exactly, the row filters, and the deflate stream of the winner.
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import { adler32, filterRow, writePng } from './png.ts';
import { deflateRaw, estimateBits, zlibOf } from './deflate.ts';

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
  // A palette, unless the image is opaque grey (grey samples are its palette already): transparent entries first (for
  // a short tRNS), then by count.
  if (counts.size <= 256 && !(grey && opaque)) {
    // The colour words are little-endian (r in the low byte), as on every platform Node runs on here.
    const e = [...counts.entries()]
      .map(([w, c]) => ({ w, c, r: w & 255, g: (w >>> 8) & 255, b: (w >>> 16) & 255, a: w >>> 24 }))
      .sort((x, y) => (x.a === 255 ? 1 : 0) - (y.a === 255 ? 1 : 0) || y.c - x.c || x.w - y.w);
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

/** The weight of an unfiltered row's bytes under a brute-force choice: 'brute' 1, 'bruteNN' NN%. */
const zeroWeightOf = (choice: string): number => (choice.length > 5 ? Number(choice.slice(5)) / 100 : 1);

/**
 * The filtered data, each row behind its filter byte: a fixed filter (0 to 4) for every row, or per row the one zlib
 * writes in the fewest bytes after the data before it ('brute', or 'bruteNN' leaning to unfiltered rows, their bytes
 * weighed at NN%), for each of `choices`.
 *
 * 'brute70': brute force with the unfiltered row's bytes weighed at 0.7, which keeps rows unfiltered where the image
 * repeats across rows (a filter row by row breaks those repeats for the rows after it). The brute-force choices run
 * together: where two of them have the same bytes in the window before a row (their choices last differed on a row
 * now out of it), zlib weighs that row's five filters once for both. The same bytes as running each alone.
 */
export function filteredAll(f: Form, width: number, height: number, choices: (number | string)[]): Uint8Array[] {
  const stride = width * f.bpp;
  const out = choices.map(() => new Uint8Array(height * (stride + 1)));
  const brute = choices.flatMap((c, i) => (typeof c === 'string' ? [i] : []));
  const weights = brute.map((i) => zeroWeightOf(choices[i] as string));
  const V = brute.length;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const r = new Uint8Array(stride + 1);
    r[0] = t;
    return r;
  });
  // lastDiff[v * V + w]: the end of the last row on which v and w chose differently (-1: none yet).
  const lastDiff = new Int32Array(V * V).fill(-1);
  const costs = Array.from({ length: V }, () => new Float64Array(5));
  const rep = new Int32Array(V);
  const types = new Int32Array(V);
  for (let y = 0; y < height; y++) {
    const cur = f.samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : f.samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    choices.forEach((c, i) => {
      if (typeof c !== 'number') return;
      out[i][at] = c;
      filterRow(c, cur, prev, f.bpp, out[i].subarray(at + 1, at + 1 + stride));
    });
    if (V === 0) continue;
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, f.bpp, trial[t].subarray(1));
    const from = Math.max(0, at - BRUTE_CONTEXT);
    for (let v = 0; v < V; v++) {
      rep[v] = v;
      for (let w = 0; w < v; w++) {
        const d = lastDiff[v * V + w];
        if (rep[w] === w && (d === -1 || d <= from)) {
          rep[v] = w;
          break;
        }
      }
      if (rep[v] !== v) continue;
      const before = out[brute[v]].subarray(from, at);
      for (let t = 0; t < 5; t++)
        costs[v][t] = deflateRawSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
    }
    for (let v = 0; v < V; v++) {
      const c = costs[rep[v]];
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = t === 0 ? c[t] * weights[v] : c[t];
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      types[v] = type;
      out[brute[v]].set(trial[type], at);
    }
    for (let v = 0; v < V; v++)
      for (let w = 0; w < V; w++) if (types[v] !== types[w]) lastDiff[v * V + w] = at + stride + 1;
  }
  return out;
}

/** The filtered data under one choice (see filteredAll). */
export function filtered(f: Form, width: number, height: number, choice: number | string): Uint8Array {
  return filteredAll(f, width, height, [choice])[0];
}

/**
 * The effort: the filter choices screened and the deflate's options (iterations, match-tree depth, the stride of
 * positions inside long matches that keep every match length, rounds of re-parsing the final blocks), at full effort and at the
 * light effort a photo-heavy image gets (`heavy`, when zlib writes its unfiltered form in at least `heavyBytes`).
 * Points per byte saved fall as an image's size grows, and such images gain little from effort (measured: under 0.7%
 * of their bytes, about 2 points of 1000 each) while costing the most time, so the light effort keeps the set's wall
 * low wherever the draw lands, by work, not by the clock. Forms of a byte a pixel get more (`small` for grey,
 * `palette`): a quarter of the data of RGBA, so the same share of bytes saved costs a quarter of the time (palettes
 * gain less from the most effort, and screen five filterings).
 */
export type Effort = { iterations: number; depth: number; stride: number; polish: number; longStart: boolean; choices: (number | string)[] };
export type Settings = { full: Effort; small: Effort; palette: Effort; heavy: Effort; heavyBytes: number; paletteChoices: (number | string)[]; dump?: (raw: Uint8Array, ct: number) => void };
export const DEFAULTS: Settings = {
  full: { iterations: 4, depth: 512, stride: 8, polish: 2, longStart: true, choices: [0, 'brute', 'brute70'] },
  small: { iterations: 8, depth: 512, stride: 2, polish: 4, longStart: true, choices: [0, 'brute', 'brute70'] },
  palette: { iterations: 6, depth: 512, stride: 4, polish: 3, longStart: true, choices: [] },
  heavy: { iterations: 3, depth: 512, stride: 8, polish: 1, longStart: true, choices: [0, 'brute'] },
  heavyBytes: 400_000,
  paletteChoices: [0, 'brute90', 'brute80', 'brute70', 'brute50'],
};

/** The rows of the filtered data in every other band of SAMPLE_BAND rows: what the estimate ranks candidates on. */
const SAMPLE_BAND = 24;
/** The match-tree depth of the estimate: on every other band for the larger forms, on all of a palette's indices. */
const ESTIMATE_DEPTH = 16;
const PALETTE_QUICK_DEPTH = 16;
/** The palette candidates written in full, the best of the quick estimate (it ranks the best within its first three). */
const PALETTE_FINAL = 3;
/** The match-tree depth of the light pass that ranks the finalists. */
const RANK_DEPTH = 128;
/** Candidates within this share of the best zlib size are ranked by the estimate of this entry's own deflate. */
const NEAR = 1.03;

function sampled(raw: Uint8Array, rowBytes: number, height: number): Uint8Array {
  const out = new Uint8Array(raw.length);
  let o = 0;
  for (let y = 0; y < height; y += 2 * SAMPLE_BAND) {
    const part = raw.subarray(y * rowBytes, Math.min(height, y + SAMPLE_BAND) * rowBytes);
    out.set(part, o);
    o += part.length;
  }
  return out.subarray(0, o);
}

/** The smallest PNG this entry finds for the image. */
export function squeeze(rgba: Uint8Array, width: number, height: number, set: Settings = DEFAULTS): Uint8Array {
  // Screen every form and filter choice by zlib; rank those near the best by an estimate of the optimal-parsing
  // deflate (zlib's ranking and ours disagree by up to 3%); write the winner with the optimal-parsing deflate.
  type Cand = { f: Form; raw: Uint8Array; bytes: number; effort: Effort };
  const cands: Cand[] = [];
  for (const f of formsOf(rgba)) {
    // On these screenshots only these choices win (measured over 24 drawn images): every row unfiltered, or brute
    // force, plain or leaning to unfiltered rows (on palette indices too: up to 21% smaller than unfiltered). The
    // unfiltered choice goes first: its bytes say whether the image is heavy.
    const extra = 12 * ((f.plte ? 1 : 0) + (f.trns ? 1 : 0)) + (f.plte ? f.plte.length : 0) + (f.trns ? f.trns.length : 0);
    const raw0 = filtered(f, width, height, 0);
    const bytes0 = deflateSync(raw0, { level: 6, memLevel: 9 }).length + extra;
    const effort = f.palette ? set.palette : bytes0 >= set.heavyBytes ? set.heavy : f.bpp === 1 ? set.small : set.full;
    cands.push({ f, raw: raw0, bytes: bytes0, effort });
    const choices = (f.palette ? set.paletteChoices : effort.choices).filter((c) => c !== 0);
    filteredAll(f, width, height, choices).forEach((raw) => cands.push({ f, raw, bytes: deflateSync(raw, { level: 6, memLevel: 9 }).length + extra, effort }));
  }
  let best = cands.reduce((a, c) => (c.bytes < a.bytes ? c : a));
  const near = cands.filter((c) => c.bytes <= best.bytes * NEAR);
  let finalists = [best];
  if (near.length > 1 && best.effort !== set.heavy) {
    const extraOf = (f: Form): number => 12 * ((f.plte ? 1 : 0) + (f.trns ? 1 : 0)) + (f.plte ? f.plte.length : 0) + (f.trns ? f.trns.length : 0);
    // A quick estimate of each; when a palette leads, the best PALETTE_FINAL palette candidates are all written and
    // the smallest kept (a palette's filters differ by little, and the estimates misrank them by up to 3%).
    const quick = near
      .map((c) => ({
        c,
        bits: c.f.palette
          ? estimateBits(c.raw, PALETTE_QUICK_DEPTH) + 8 * extraOf(c.f)
          : estimateBits(sampled(c.raw, width * c.f.bpp + 1, height), ESTIMATE_DEPTH) + 4 * extraOf(c.f), // half the rows: half the extra
      }))
      .sort((x, y) => x.bits - y.bits);
    finalists = quick[0].c.f.palette ? quick.filter((q) => q.c.f.palette).slice(0, PALETTE_FINAL).map((q) => q.c) : [quick[0].c];
  }
  // Several finalists: ranked by a light pass of the deflate (one iteration, no re-parse rounds), the best then
  // written at its own effort.
  if (finalists.length > 1) {
    let bestLen = Infinity;
    for (const c of finalists) {
      const len = deflateRaw(c.raw, { iterations: 1, maxChain: RANK_DEPTH, nice: 258, maxBlocks: 30, stride: 8, polish: 0, longStart: false }).length;
      if (len < bestLen) {
        bestLen = len;
        best = c;
      }
    }
  } else best = finalists[0];
  return encode(best.f, best.raw, best.effort, width, height, set);
}

/** The PNG of one candidate, its data written by the optimal-parsing deflate (zlib's, should that not inflate back). */
function encode(f: Form, raw: Uint8Array, effort: Effort, width: number, height: number, set: Settings): Uint8Array {
  set.dump?.(raw, f.ct);
  let z = zlibOf(deflateRaw(raw, { iterations: effort.iterations, maxChain: effort.depth, nice: 258, maxBlocks: 30, stride: effort.stride, polish: effort.polish, longStart: effort.longStart }), adler32(raw));
  let back: Uint8Array | null = null;
  try {
    back = inflateSync(z);
  } catch {
    back = null;
  }
  if (back === null || Buffer.compare(back, raw) !== 0) z = new Uint8Array(deflateSync(raw, { level: 9, memLevel: 9 }));
  return writePng(width, height, f.ct, f.plte, f.trns, z);
}

/** A plain PNG of the image (RGBA, Paeth, zlib 9): the fallback should the squeezed one not decode back exactly. */
export function plainPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const f: Form = { ct: 6, bpp: 4, samples: rgba, plte: null, trns: null, palette: false };
  return writePng(width, height, 6, null, null, new Uint8Array(deflateSync(filtered(f, width, height, 4), { level: 9 })));
}

