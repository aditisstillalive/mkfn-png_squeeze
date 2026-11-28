// An optimal-parsing deflate encoder (RFC 1951), written for this entry in the manner of zopfli: every match the
// match finder sees is cached once, then each block's parse is the shortest path through the data under a bit-cost
// model, iterated with the model re-estimated from the last parse; blocks are split where two Huffman codes beat one,
// and each block's code lengths are length-limited (package-merge) with the cheapest header encoding. Deterministic:
// every bound is a count of work. The two hot loops (findMatches, shortestPath) run in the WebAssembly core (core.ts),
// which mirrors the TypeScript here step for step and writes the same bytes, two to five times faster.

import { coreFindMatches, coreShortestPath, type CoreMatches } from './core.ts';

// ---------------------------------------------------------------- deflate's tables

const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

/** Length (3 to 258) to its symbol (257 to 285), extra bit count and extra value. */
const LEN_SYM = new Uint16Array(259);
const LEN_EB = new Uint8Array(259);
const LEN_EV = new Uint16Array(259);
for (let s = 0; s < 29; s++) {
  const cnt = s === 28 ? 1 : 1 << LEXT[s];
  for (let k = 0; k < cnt && LBASE[s] + k <= 258; k++) {
    const L = LBASE[s] + k;
    LEN_SYM[L] = 257 + s;
    LEN_EB[L] = LEXT[s];
    LEN_EV[L] = k;
  }
}
/** Distance (1 to 32768) to its symbol (0 to 29). */
const DIST_SYM = new Uint8Array(32769);
for (let s = 0; s < 30; s++) for (let d = DBASE[s]; d < DBASE[s] + (1 << DEXT[s]) && d <= 32768; d++) DIST_SYM[d] = s;

const WINDOW = 32768;
const MAX_MATCH = 258;
/** The shortest match the second start's greedy parse takes. */
const LONG_START = 12;
/** The iterations run from each start before the better goes on. */
const PROBE = 1;
/** The passes priced by whole code lengths after the iterations. */
const EXACT = 1;
/** The flag of a cached match that is the tail of a long match found before: the parse tries only its full length. */
const TAIL = 1 << 24;

// ---------------------------------------------------------------- the match cache

/**
 * Every position's matches, as breakpoints: for a position p, pool[start[p] .. start[p+1]) holds
 * (length << 15 | dist - 1) with lengths increasing, so a length L is reached by the first breakpoint at or past L.
 * The finder is a binary tree over the window (as libdeflate's bt_matchfinder) with a hash table for length 3. A match
 * of at least `nice` bytes ends a search; the positions it covers ("interior") still go into the tree, and their
 * matches, the long match's own tail among them, are flagged TAIL: the parse tries each only at its full length.
 */
export type Matches = { start: Int32Array | Uint32Array; pool: Uint32Array; core?: CoreMatches['core'] };

/** Whether the WebAssembly core runs the match finder and the shortest path (the TypeScript twins otherwise). */
let useCore = true;
export function setCore(on: boolean): void {
  useCore = on;
}

/** The pool, twice as large. */
function grow(pool: Uint32Array): Uint32Array {
  const g = new Uint32Array(pool.length * 2);
  g.set(pool);
  return g;
}

export function findMatches(data: Uint8Array, depth: number, nice: number, stride = 0): Matches {
  if (useCore) return coreFindMatches(data, depth, nice, stride);
  const n = data.length;
  // w4[i]: the four bytes from i as one word, to compare matches four bytes a step.
  const w4 = new Int32Array(n);
  for (let i = 0; i + 3 < n; i++) w4[i] = (data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3];
  const H4 = 18;
  const H3 = 15;
  const head4 = new Int32Array(1 << H4).fill(-WINDOW - 1);
  const head3 = new Int32Array(1 << H3).fill(-WINDOW - 1);
  // The binary tree over the window: child[2 * (p & mask)] the left (lesser) subtree of position p, + 1 the right.
  const child = new Int32Array(2 * WINDOW);
  const MASK = WINDOW - 1;
  const start = new Int32Array(n + 1);
  let pool = new Uint32Array(Math.max(1024, n));
  let np = 0;
  let skip = 0;
  let skipLen = 0;
  let skipDist = 0;
  let kDist = 0;
  let kEnd = 0;
  for (let pos = 0; pos < n; pos++) {
    start[pos] = np;
    const maxLen = Math.min(MAX_MATCH, n - pos);
    // Inside a long match ("interior"): the position still goes into the tree, and what it finds, with the long
    // match's own tail, is recorded flagged TAIL (the parse takes each whole), so the parse there stays cheap.
    const interior = skip > 0;
    const flag = interior && (stride === 0 || pos % stride !== 0) ? TAIL : 0;
    if (interior) {
      skip--;
      skipLen--;
    }
    if (maxLen < 4) {
      if (maxLen === 3) {
        // Too near the end for the tree: a length-3 match from the hash table alone.
        const h3 = Math.imul((data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2], 0x9e3779b1) >>> (32 - H3);
        const c3 = head3[h3];
        if (pos - c3 <= WINDOW && data[c3] === data[pos] && data[c3 + 1] === data[pos + 1] && data[c3 + 2] === data[pos + 2]) {
          if (np === pool.length) pool = grow(pool);
          pool[np++] = flag | (3 << 15) | (pos - c3 - 1);
        }
      }
      continue;
    }
    const cutoff = pos - WINDOW;
    const h3 = Math.imul((data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2], 0x9e3779b1) >>> (32 - H3);
    const c3 = head3[h3];
    head3[h3] = pos;
    let best = 2;
    if (!interior && c3 > cutoff && data[c3] === data[pos] && data[c3 + 1] === data[pos + 1] && data[c3 + 2] === data[pos + 2]) {
      best = 3;
      if (np === pool.length) pool = grow(pool);
      pool[np++] = (3 << 15) | (pos - c3 - 1);
    }
    const h4 = Math.imul(w4[pos], 0x9e3779b1) >>> (32 - H4);
    let cur = head4[h4];
    head4[h4] = pos;
    let ltSlot = 2 * (pos & MASK);
    let gtSlot = ltSlot + 1;
    const niceHere = nice < maxLen ? nice : maxLen;
    if (cur <= cutoff) {
      child[ltSlot] = -WINDOW - 1;
      child[gtSlot] = -WINDOW - 1;
      if (interior && skipLen >= 3) {
        if (np === pool.length) pool = grow(pool);
        pool[np++] = TAIL | (skipLen << 15) | (skipDist - 1);
      }
      continue;
    }
    let bestLt = 0;
    let bestGt = 0;
    let len = 0;
    let left = depth;
    for (;;) {
      if (data[cur + len] === data[pos + len]) {
        len++;
        const dist = pos - cur;
        if (dist === kDist && kEnd - pos > len) len = Math.min(kEnd - pos, maxLen);
        while (len + 4 <= maxLen && w4[cur + len] === w4[pos + len]) len += 4;
        while (len < maxLen && data[cur + len] === data[pos + len]) len++;
        if (len >= 32 && (dist !== kDist || pos + len > kEnd)) {
          // Remember how far this distance is known to match, so the next positions need not compare it again.
          kDist = dist;
          kEnd = pos + len;
        }
        if (len > best) {
          best = len;
          if (np === pool.length) pool = grow(pool);
          pool[np++] = flag | (len << 15) | (pos - cur - 1);
        }
        if (len >= niceHere) {
          child[ltSlot] = child[2 * (cur & MASK)];
          child[gtSlot] = child[2 * (cur & MASK) + 1];
          break;
        }
      }
      if (data[cur + len] < data[pos + len]) {
        child[ltSlot] = cur;
        ltSlot = 2 * (cur & MASK) + 1;
        cur = child[ltSlot];
        bestLt = len;
        if (bestGt < len) len = bestGt;
      } else {
        child[gtSlot] = cur;
        gtSlot = 2 * (cur & MASK);
        cur = child[gtSlot];
        bestGt = len;
        if (bestLt < len) len = bestLt;
      }
      if (cur <= cutoff || --left === 0) {
        child[ltSlot] = -WINDOW - 1;
        child[gtSlot] = -WINDOW - 1;
        break;
      }
    }
    if (interior && skipLen > best && skipLen >= 3) {
      if (np === pool.length) pool = grow(pool);
      pool[np++] = TAIL | (skipLen << 15) | (skipDist - 1);
    }
    if (best >= nice) {
      skip = best - 1;
      skipLen = best;
      skipDist = (pool[np - 1] & 0x7fff) + 1;
    }
  }
  start[n] = np;
  return { start, pool };
}

// ---------------------------------------------------------------- LZ77 sequences

/** A parse: each item a literal (dist 0, litlen the byte) or a match (litlen its length, dist its distance). */
class Lz {
  litlen = new Uint16Array(1024);
  dist = new Uint16Array(1024);
  size = 0;
  push(ll: number, d: number): void {
    if (this.size === this.litlen.length) {
      const a = new Uint16Array(this.size * 2);
      a.set(this.litlen);
      this.litlen = a;
      const b = new Uint16Array(this.size * 2);
      b.set(this.dist);
      this.dist = b;
    }
    this.litlen[this.size] = ll;
    this.dist[this.size++] = d;
  }
  append(o: Lz, from = 0, to = o.size): void {
    for (let i = from; i < to; i++) this.push(o.litlen[i], o.dist[i]);
  }
}

/** Symbol counts of items [from, to): ll (286 + 2 unused) and d (30 + 2 unused), the end of block counted once. */
function histogram(lz: Lz, from: number, to: number, ll: Float64Array, d: Float64Array): void {
  ll.fill(0);
  d.fill(0);
  for (let i = from; i < to; i++) {
    const dist = lz.dist[i];
    if (dist === 0) ll[lz.litlen[i]]++;
    else {
      ll[LEN_SYM[lz.litlen[i]]]++;
      d[DIST_SYM[dist]]++;
    }
  }
  ll[256] = 1;
}

/** A greedy parse of data[from, to) from the match cache, a literal kept when the next position's match is longer. */
function greedy(data: Uint8Array, m: Matches, from: number, to: number, out: Lz, minLen: number): void {
  const longest = (p: number): number => {
    const e = m.start[p + 1];
    return e > m.start[p] ? Math.min((m.pool[e - 1] >>> 15) & 511, to - p) : 0;
  };
  let p = from;
  while (p < to) {
    const L = longest(p);
    if (L >= minLen && !(p + 1 < to && longest(p + 1) > L + 1)) {
      out.push(L, (m.pool[m.start[p + 1] - 1] & 0x7fff) + 1);
      p += L;
    } else {
      out.push(data[p], 0);
      p++;
    }
  }
}

// ---------------------------------------------------------------- the shortest path

/** Bit costs from symbol counts: -log2 of each symbol's share (a symbol never seen costs as if seen once). */
function costsOf(ll: Float64Array, d: Float64Array, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array): void {
  const llc = new Float64Array(288);
  const dc = new Float64Array(32);
  const ent = (counts: Float64Array, n: number, out: Float64Array) => {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += counts[i];
    const ls = sum > 0 ? Math.log2(sum) : 0;
    for (let i = 0; i < n; i++) out[i] = counts[i] > 0 ? ls - Math.log2(counts[i]) : ls;
  };
  ent(ll, 286, llc);
  ent(d, 30, dc);
  for (let i = 0; i < 256; i++) litCost[i] = llc[i];
  for (let L = 3; L <= 258; L++) lenCost[L] = llc[LEN_SYM[L]] + LEN_EB[L];
  for (let dd = 1; dd <= 32768; dd++) {
    const s = DIST_SYM[dd];
    distCost[dd] = dc[s] + DEXT[s];
  }
}

/** Scratch arrays for the shortest path, grown to the largest block. */
let pathCost = new Float64Array(0);
let pathLen = new Uint16Array(0);
let pathDist = new Uint16Array(0);

/** The cheapest parse of data[from, to) under the costs, appended to `out`. */
function shortestPath(data: Uint8Array, m: Matches, from: number, to: number, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array, out: Lz): void {
  const N = to - from;
  if (m.core) {
    const { plen, pdist } = coreShortestPath(m as CoreMatches, from, to, litCost, lenCost, distCost);
    walkBack(data, from, N, plen, pdist, out);
    return;
  }
  if (pathCost.length < N + 1) {
    pathCost = new Float64Array(N + 1);
    pathLen = new Uint16Array(N + 1);
    pathDist = new Uint16Array(N + 1);
  }
  const cost = pathCost;
  const plen = pathLen;
  const pdist = pathDist;
  cost.fill(Infinity, 0, N + 1);
  cost[0] = 0;
  const { start, pool } = m;
  for (let i = 0; i < N; i++) {
    const c = cost[i];
    const pos = from + i;
    const t = c + litCost[data[pos]];
    if (t < cost[i + 1]) {
      cost[i + 1] = t;
      plen[i + 1] = 1;
    }
    const e = start[pos + 1];
    let prevLen = 2;
    const room = N - i;
    for (let k = start[pos]; k < e; k++) {
      const v = pool[k];
      const L = (v >>> 15) & 511;
      const d = (v & 0x7fff) + 1;
      const Lmax = L < room ? L : room;
      const dc = c + distCost[d];
      for (let l = v & TAIL ? (Lmax < 3 ? 3 : Lmax) : prevLen + 1; l <= Lmax; l++) {
        const tt = dc + lenCost[l];
        if (tt < cost[i + l]) {
          cost[i + l] = tt;
          plen[i + l] = l;
          pdist[i + l] = d;
        }
      }
      if (L >= room) break;
      prevLen = L;
    }
  }
  walkBack(data, from, N, plen, pdist, out);
}

/** The items of the path ending at N, by its back links, appended to `out` in order. */
function walkBack(data: Uint8Array, from: number, N: number, plen: Uint16Array, pdist: Uint16Array, out: Lz): void {
  // Walk back from the end, then write the items forward.
  let count = 0;
  for (let j = N; j > 0; j -= plen[j]) count++;
  const items = new Int32Array(count);
  let k = count;
  for (let j = N; j > 0; j -= plen[j]) items[--k] = j;
  for (let q = 0; q < count; q++) {
    const j = items[q];
    const l = plen[j];
    if (l === 1) out.push(data[from + j - 1], 0);
    else out.push(l, pdist[j]);
  }
}

// ---------------------------------------------------------------- Huffman codes

/**
 * Code lengths of at most maxBits for the counts, into out (0 for a symbol never seen): Huffman's own when they fit
 * (most blocks), else package-merge's.
 */
export function limitedLengths(freq: ArrayLike<number>, n: number, maxBits: number, out: Uint8Array): void {
  if (huffmanLengths(freq, n, maxBits, out)) return;
  packageMerge(freq, n, maxBits, out);
}

const hSym = new Int32Array(320);
const hW = new Float64Array(640);
const hParent = new Int32Array(640);

/** Huffman's code lengths by the two-queue method; false when one is past maxBits. */
function huffmanLengths(freq: ArrayLike<number>, n: number, maxBits: number, out: Uint8Array): boolean {
  out.fill(0, 0, n);
  let m = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) hSym[m++] = i;
  if (m === 0) return true;
  if (m === 1) {
    out[hSym[0]] = 1;
    return true;
  }
  const syms = Array.from(hSym.subarray(0, m)).sort((a, b) => freq[a] - freq[b] || a - b);
  // Leaves 0 .. m-1 (ascending weight), internal nodes m .. 2m-2 made in ascending weight order.
  for (let i = 0; i < m; i++) hW[i] = freq[syms[i]];
  let leaf = 0;
  let node = m;
  for (let k = m; k < 2 * m - 1; k++) {
    let a: number;
    let b: number;
    if (leaf < m && (node >= k || hW[leaf] <= hW[node])) a = leaf++;
    else a = node++;
    if (leaf < m && (node >= k || hW[leaf] <= hW[node])) b = leaf++;
    else b = node++;
    hW[k] = hW[a] + hW[b];
    hParent[a] = k;
    hParent[b] = k;
  }
  // Depths from the root down (parents come after their children).
  const depth = new Uint8Array(2 * m - 1);
  depth[2 * m - 2] = 0;
  for (let k = 2 * m - 3; k >= 0; k--) {
    depth[k] = depth[hParent[k]] + 1;
    if (k < m && depth[k] > maxBits) return false;
  }
  for (let i = 0; i < m; i++) out[syms[i]] = depth[i];
  return true;
}

/** Code lengths of at most maxBits by package-merge (optimal under the limit). */
function packageMerge(freq: ArrayLike<number>, n: number, maxBits: number, out: Uint8Array): void {
  out.fill(0, 0, n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return;
  if (m === 1) {
    out[syms[0]] = 1;
    return;
  }
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  const leafW = syms.map((s) => freq[s]);
  // lists[j]: weights and, per item, the symbol index (a leaf) or -1 (a package of two items of lists[j - 1]).
  const lw: Float64Array[] = [];
  const ls: Int32Array[] = [];
  let curW = Float64Array.from(leafW);
  let curS = Int32Array.from(syms.map((_, i) => i));
  lw.push(curW);
  ls.push(curS);
  const cap = 2 * m - 2;
  for (let j = 1; j < maxBits; j++) {
    const pk = curW.length >> 1;
    const size = Math.min(cap, m + pk);
    const nw = new Float64Array(size);
    const ns = new Int32Array(size);
    let a = 0;
    let b = 0;
    for (let o = 0; o < size; o++) {
      const pw = b < pk ? curW[2 * b] + curW[2 * b + 1] : Infinity;
      if (a < m && leafW[a] <= pw) {
        nw[o] = leafW[a];
        ns[o] = a++;
      } else {
        nw[o] = pw;
        ns[o] = -1;
        b++;
      }
    }
    curW = nw;
    curS = ns;
    lw.push(nw);
    ls.push(ns);
  }
  let take = cap;
  for (let j = maxBits - 1; j >= 0 && take > 0; j--) {
    const s = ls[j];
    let packages = 0;
    for (let i = 0; i < take; i++) {
      if (s[i] >= 0) out[syms[s[i]]]++;
      else packages++;
    }
    take = 2 * packages;
  }
}

/** Canonical codes, bit-reversed for writing LSB first. */
function codesOf(lengths: Uint8Array, n: number): Uint16Array {
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b < 16; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const out = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    let c = next[len]++;
    let r = 0;
    for (let k = 0; k < len; k++) {
      r = (r << 1) | (c & 1);
      c >>= 1;
    }
    out[i] = r;
  }
  return out;
}

/**
 * zopfli's trick for code-length runs: counts nearly equal over a stretch are made equal, so the header's run-length
 * codes hold the lengths in fewer bits; worth it when the header saving beats the data's loss (the caller weighs both).
 */
function optimizeForRle(counts: Float64Array, length: number): Float64Array {
  const c = counts.slice();
  while (length > 0 && c[length - 1] === 0) length--;
  if (length === 0) return c;
  const good = new Uint8Array(length);
  let symbol = c[0];
  let stride = 0;
  for (let i = 0; i <= length; i++) {
    if (i === length || c[i] !== symbol) {
      if ((symbol === 0 && stride >= 5) || (symbol !== 0 && stride >= 7)) for (let k = 0; k < stride; k++) good[i - k - 1] = 1;
      stride = 1;
      if (i !== length) symbol = c[i];
    } else stride++;
  }
  stride = 0;
  let limit = c[0];
  let sum = 0;
  for (let i = 0; i <= length; i++) {
    if (i === length || good[i] || Math.abs(c[i] - limit) >= 4) {
      if (stride >= 4 || (stride >= 3 && sum === 0)) {
        let v = Math.floor((sum + stride / 2) / stride);
        if (v < 1) v = 1;
        if (sum === 0) v = 0;
        for (let k = 0; k < stride; k++) c[i - k - 1] = v;
      }
      stride = 0;
      sum = 0;
      if (i < length - 3) limit = Math.floor((c[i] + c[i + 1] + c[i + 2] + c[i + 3] + 2) / 4);
      else if (i < length) limit = c[i];
      else limit = 0;
    }
    stride++;
    if (i !== length) sum += c[i];
  }
  return c;
}

// ---------------------------------------------------------------- the block header

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

type Tree = { hlit: number; hdist: number; hclen: number; clLen: Uint8Array; rle: number[]; bits: number };

/** The header holding the code lengths, run-length coded with the codes 16, 17 and 18 as `flags` allows. */
function treeOf(ll: Uint8Array, dl: Uint8Array, flags: number): Tree {
  let hlit = 286;
  while (hlit > 257 && ll[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dl[hdist - 1] === 0) hdist--;
  const lens = new Uint8Array(hlit + hdist);
  lens.set(ll.subarray(0, hlit));
  lens.set(dl.subarray(0, hdist), hlit);
  const use16 = flags & 1;
  const use17 = flags & 2;
  const use18 = flags & 4;
  const rle: number[] = []; // pairs: symbol, extra value
  const N = lens.length;
  for (let i = 0; i < N; ) {
    const v = lens[i];
    let count = 1;
    while (i + count < N && lens[i + count] === v) count++;
    i += count;
    if (v === 0) {
      while (use18 && count >= 11) {
        const k = Math.min(count, 138);
        rle.push(18, k - 11);
        count -= k;
      }
      while (use17 && count >= 3) {
        const k = Math.min(count, 10);
        rle.push(17, k - 3);
        count -= k;
      }
    } else if (use16 && count >= 4) {
      rle.push(v, 0);
      count--;
      while (count >= 3) {
        const k = Math.min(count, 6);
        rle.push(16, k - 3);
        count -= k;
      }
    }
    while (count-- > 0) rle.push(v, 0);
  }
  let best = headerOf(hlit, hdist, rle);
  // Then the runs written the cheapest way under the code-length code just built, and the code built again.
  for (let pass = 0; pass < HEADER_PASSES; pass++) {
    const t = headerOf(hlit, hdist, optimalRle(lens, best.clLen));
    if (t.bits >= best.bits) break;
    best = t;
  }
  return best;
}

/** The header of the given code-length symbols: their code, its size, and the bits of all of it. */
function headerOf(hlit: number, hdist: number, rle: number[]): Tree {
  const clCount = new Float64Array(19);
  for (let i = 0; i < rle.length; i += 2) clCount[rle[i]]++;
  const clLen = new Uint8Array(19);
  limitedLengths(clCount, 19, 7, clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 14 + 3 * hclen;
  for (let i = 0; i < rle.length; i += 2) {
    const s = rle[i];
    bits += clLen[s] + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
  }
  return { hlit, hdist, hclen, clLen, rle, bits };
}

const HEADER_PASSES = 2;

/** Each run of equal lengths written as the cheapest mix of literals and repeats, priced by clLen (unused: 8 bits). */
function optimalRle(lens: Uint8Array, clLen: Uint8Array): number[] {
  const c = (s: number): number => (clLen[s] || 8) + (s === 16 ? 2 : s === 17 ? 3 : s === 18 ? 7 : 0);
  const rle: number[] = [];
  const N = lens.length;
  const dp = new Float64Array(N + 2);
  const how = new Int32Array(N + 2); // symbol << 16 | count
  for (let i = 0; i < N; ) {
    const v = lens[i];
    let count = 1;
    while (i + count < N && lens[i + count] === v) count++;
    i += count;
    dp.fill(Infinity, 0, count + 1);
    dp[0] = 0;
    for (let k = 0; k < count; k++) {
      const base = dp[k];
      if (base === Infinity) continue;
      if (base + c(v) < dp[k + 1]) {
        dp[k + 1] = base + c(v);
        how[k + 1] = (v << 16) | 1;
      }
      if (v === 0) {
        for (let r = 3; r <= 10 && k + r <= count; r++)
          if (base + c(17) < dp[k + r]) {
            dp[k + r] = base + c(17);
            how[k + r] = (17 << 16) | r;
          }
        for (let r = 11; r <= 138 && k + r <= count; r++)
          if (base + c(18) < dp[k + r]) {
            dp[k + r] = base + c(18);
            how[k + r] = (18 << 16) | r;
          }
      } else if (k >= 1) {
        for (let r = 3; r <= 6 && k + r <= count; r++)
          if (base + c(16) < dp[k + r]) {
            dp[k + r] = base + c(16);
            how[k + r] = (16 << 16) | r;
          }
      }
    }
    const toks: number[] = [];
    for (let k = count; k > 0; ) {
      const sym = how[k] >>> 16;
      const r = how[k] & 0xffff;
      toks.push(sym, sym === 16 ? r - 3 : sym === 17 ? r - 3 : sym === 18 ? r - 11 : 0);
      k -= r;
    }
    for (let t = toks.length - 2; t >= 0; t -= 2) rle.push(toks[t], toks[t + 1]);
  }
  return rle;
}

function bestTree(ll: Uint8Array, dl: Uint8Array): Tree {
  let best: Tree | null = null;
  for (let f = 0; f < 8; f++) {
    const t = treeOf(ll, dl, f);
    if (best === null || t.bits < best.bits) best = t;
  }
  return best!;
}

/** Distance code lengths patched so that at least two codes are present (some decoders want a complete code). */
function patchDistances(dl: Uint8Array): void {
  let used = 0;
  for (let i = 0; i < 30; i++) if (dl[i]) used++;
  if (used >= 2) return;
  if (used === 0) {
    dl[0] = 1;
    dl[1] = 1;
  } else dl[dl[0] ? 1 : 0] = 1;
}

/** The data bits of a block under lengths (extra bits included). */
function dataBits(ll: Float64Array, d: Float64Array, lll: Uint8Array, dll: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < 286; i++) bits += ll[i] * (lll[i] + (i >= 265 && i < 285 ? LEXT[i - 257] : 0));
  for (let i = 0; i < 30; i++) bits += d[i] * (dll[i] + DEXT[i]);
  return bits;
}

type Code = { ll: Uint8Array; dl: Uint8Array; tree: Tree; bits: number };

/** The cheapest dynamic code for the counts: plain or run-length-friendly lengths, each with its best header. */
function dynamicCode(ll: Float64Array, d: Float64Array, quick = false): Code {
  let best: Code | null = null;
  for (let variant = 0; variant < (quick ? 1 : 2); variant++) {
    const cll = variant === 0 ? ll : optimizeForRle(ll, 286);
    const cd = variant === 0 ? d : optimizeForRle(d, 30);
    const lll = new Uint8Array(288);
    const dll = new Uint8Array(32);
    limitedLengths(cll, 286, 15, lll);
    limitedLengths(cd, 30, 15, dll);
    patchDistances(dll);
    const tree = quick ? treeOf(lll, dll, 7) : bestTree(lll, dll);
    const bits = 3 + tree.bits + dataBits(ll, d, lll, dll);
    if (best === null || bits < best.bits) best = { ll: lll, dl: dll, tree, bits };
  }
  return best!;
}

const FIXED_LL = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LL[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DL = new Uint8Array(32).fill(5);

// ---------------------------------------------------------------- block splitting

/** The granularity of split points, in items: a range's counts are a difference of prefix sums at these steps. */
const SPLIT_STEP = 8;
/** At most this many chunks (the step grows for longer parses): the prefix sums stay under 42 MB. */
const SPLIT_CHUNKS = 32768;

/** Split points (item indices) of lz where coding the parts apart is cheaper, at most maxBlocks blocks. */
function splitPoints(lz: Lz, maxBlocks: number): number[] {
  const step = Math.max(SPLIT_STEP, Math.ceil(lz.size / SPLIT_CHUNKS));
  const nch = Math.ceil(lz.size / step);
  if (nch < 4) return [];
  // Prefix sums of the symbol counts at every `step` items.
  const pll = new Int32Array((nch + 1) * 288);
  const pd = new Int32Array((nch + 1) * 32);
  for (let c = 0; c < nch; c++) {
    const ob = (c + 1) * 288;
    const od = (c + 1) * 32;
    pll.copyWithin(ob, c * 288, (c + 1) * 288);
    pd.copyWithin(od, c * 32, (c + 1) * 32);
    const end = Math.min(lz.size, (c + 1) * step);
    for (let i = c * step; i < end; i++) {
      const dist = lz.dist[i];
      if (dist === 0) pll[ob + lz.litlen[i]]++;
      else {
        pll[ob + LEN_SYM[lz.litlen[i]]]++;
        pd[od + DIST_SYM[dist]]++;
      }
    }
  }
  const ll = new Float64Array(288);
  const d = new Float64Array(32);
  /** Estimated bits of the chunks [a, b) as one block. */
  const cost = (a: number, b: number): number => {
    for (let k = 0; k < 288; k++) ll[k] = pll[b * 288 + k] - pll[a * 288 + k];
    for (let k = 0; k < 32; k++) d[k] = pd[b * 32 + k] - pd[a * 32 + k];
    ll[256] = 1;
    return dynamicCode(ll, d, true).bits;
  };
  /** A quicker estimate for the search: the entropy of the counts, their extra bits, and about 4 header bits a symbol used. */
  const approx = (a: number, b: number): number => {
    let bits = 0;
    let sum = 1;
    let used = 1;
    for (let k = 0; k < 286; k++) {
      const c = pll[b * 288 + k] - pll[a * 288 + k];
      if (c > 0) {
        sum += c;
        used++;
        bits -= c * Math.log2(c);
        if (k > 256) bits += c * LEXT[k - 257];
      }
    }
    bits += sum * Math.log2(sum);
    let dsum = 0;
    for (let k = 0; k < 30; k++) {
      const c = pd[b * 32 + k] - pd[a * 32 + k];
      if (c > 0) {
        dsum += c;
        used++;
        bits += c * DEXT[k] - c * Math.log2(c);
      }
    }
    if (dsum > 0) bits += dsum * Math.log2(dsum);
    return bits + 4 * used + 40;
  };
  const splits: number[] = [];
  const done = new Set<number>();
  for (;;) {
    if (splits.length + 1 >= maxBlocks) break;
    // The longest range not yet done.
    const bounds = [0, ...splits, nch];
    let lstart = -1;
    let lend = -1;
    for (let i = 0; i + 1 < bounds.length; i++) {
      if (done.has(bounds[i])) continue;
      if (bounds[i + 1] - bounds[i] > lend - lstart) {
        lstart = bounds[i];
        lend = bounds[i + 1];
      }
    }
    if (lstart < 0 || lend - lstart < 2) break;
    // The minimum over split points by a narrowing grid search (as zopfli's FindMinimum), then the points left.
    let lo = lstart + 1;
    let hi = lend - 1;
    let bestPos = lo;
    let bestCost = Infinity;
    const POINTS = 31;
    for (;;) {
      if (hi - lo <= POINTS) {
        for (let p = lo; p <= hi; p++) {
          const v = approx(lstart, p) + approx(p, lend);
          if (v < bestCost) {
            bestCost = v;
            bestPos = p;
          }
        }
        break;
      }
      const pts: number[] = [];
      const vals: number[] = [];
      for (let k = 0; k < POINTS; k++) {
        const p = lo + Math.floor(((hi - lo) * (k + 1)) / (POINTS + 1));
        pts.push(p);
        vals.push(approx(lstart, p) + approx(p, lend));
      }
      let bi = 0;
      for (let k = 1; k < POINTS; k++) if (vals[k] < vals[bi]) bi = k;
      if (vals[bi] > bestCost) break;
      bestCost = vals[bi];
      bestPos = pts[bi];
      lo = bi === 0 ? lo : pts[bi - 1];
      hi = bi === POINTS - 1 ? hi : pts[bi + 1];
    }
    const whole = cost(lstart, lend);
    if (bestPos > lstart && bestPos < lend) bestCost = cost(lstart, bestPos) + cost(bestPos, lend);
    if (bestCost >= whole - 8 || bestPos <= lstart || bestPos >= lend) done.add(lstart);
    else {
      splits.push(bestPos);
      splits.sort((x, y) => x - y);
    }
  }
  return splits.map((c) => Math.min(lz.size, c * step));
}

// ---------------------------------------------------------------- the bit writer

class Bits {
  buf: Uint8Array;
  pos = 0;
  acc = 0;
  n = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
  }
  put(v: number, bits: number): void {
    this.acc |= v << this.n;
    this.n += bits;
    while (this.n >= 8) {
      if (this.pos === this.buf.length) {
        const g = new Uint8Array(this.buf.length * 2);
        g.set(this.buf);
        this.buf = g;
      }
      this.buf[this.pos++] = this.acc & 255;
      this.acc >>>= 8;
      this.n -= 8;
    }
  }
  bytes(): Uint8Array {
    if (this.n > 0) this.put(0, 8 - this.n);
    return this.buf.subarray(0, this.pos);
  }
}

/** Writes items [from, to) of lz as one block, dynamic or fixed, whichever is smaller. */
function writeBlock(w: Bits, lz: Lz, from: number, to: number, final: boolean): void {
  const ll = new Float64Array(288);
  const d = new Float64Array(32);
  histogram(lz, from, to, ll, d);
  const dyn = dynamicCode(ll, d);
  const fixedBits = 3 + dataBits(ll, d, FIXED_LL, FIXED_DL);
  const fixed = fixedBits < dyn.bits;
  const lll = fixed ? FIXED_LL : dyn.ll;
  const dll = fixed ? FIXED_DL : dyn.dl;
  w.put(final ? 1 : 0, 1);
  w.put(fixed ? 1 : 2, 2);
  if (!fixed) {
    const t = dyn.tree;
    w.put(t.hlit - 257, 5);
    w.put(t.hdist - 1, 5);
    w.put(t.hclen - 4, 4);
    for (let i = 0; i < t.hclen; i++) w.put(t.clLen[CL_ORDER[i]], 3);
    const clCodes = codesOf(t.clLen, 19);
    for (let i = 0; i < t.rle.length; i += 2) {
      const s = t.rle[i];
      w.put(clCodes[s], t.clLen[s]);
      if (s === 16) w.put(t.rle[i + 1], 2);
      else if (s === 17) w.put(t.rle[i + 1], 3);
      else if (s === 18) w.put(t.rle[i + 1], 7);
    }
  }
  const llCodes = codesOf(lll, 288);
  const dCodes = codesOf(dll, 32);
  for (let i = from; i < to; i++) {
    const dist = lz.dist[i];
    const v = lz.litlen[i];
    if (dist === 0) w.put(llCodes[v], lll[v]);
    else {
      const s = LEN_SYM[v];
      w.put(llCodes[s], lll[s]);
      if (LEN_EB[v]) w.put(LEN_EV[v], LEN_EB[v]);
      const ds = DIST_SYM[dist];
      w.put(dCodes[ds], dll[ds]);
      if (DEXT[ds]) w.put(dist - DBASE[ds], DEXT[ds]);
    }
  }
  w.put(llCodes[256], lll[256]);
}

/** Exact bits of items [from, to) as the block writeBlock would write. */
function exactBits(lz: Lz, from: number, to: number): number {
  const ll = new Float64Array(288);
  const d = new Float64Array(32);
  histogram(lz, from, to, ll, d);
  return Math.min(dynamicCode(ll, d).bits, 3 + dataBits(ll, d, FIXED_LL, FIXED_DL));
}

// ---------------------------------------------------------------- the encoder

/**
 * iterations: of the cost model; maxChain: the match tree's search depth; nice: the length that ends a search;
 * maxBlocks: per split; stride: every stride-th position inside a long match keeps all its match lengths (0: none);
 * polish: rounds of re-parsing each final block on its own costs and splitting again; longStart: probe a second start,
 * a greedy parse of long matches only (it wins on photo-like data only).
 */
export type Options = { iterations: number; maxChain: number; nice: number; maxBlocks: number; stride?: number; polish?: number; longStart?: boolean };

/** The raw deflate stream of data. */
export function deflateRaw(data: Uint8Array, opt: Options, matches?: Matches): Uint8Array {
  const m = matches ?? findMatches(data, opt.maxChain, opt.nice, opt.stride ?? 0);
  const n = data.length;
  // Split on a greedy parse, then optimise each block's parse on its own costs.
  const g = new Lz();
  greedy(data, m, 0, n, g, 3);
  const gs = splitPoints(g, opt.maxBlocks);
  // Item indices to byte positions.
  const bytePos: number[] = [0];
  {
    let p = 0;
    let k = 0;
    for (let i = 0; i < g.size; i++) {
      if (k < gs.length && gs[k] === i) {
        bytePos.push(p);
        k++;
      }
      p += g.dist[i] === 0 ? 1 : g.litlen[i];
    }
    bytePos.push(n);
  }
  const all = new Lz();
  const blockItems: number[] = [0];
  const litCost = new Float64Array(256);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(32769);
  const ll = new Float64Array(288);
  const d = new Float64Array(32);
  /**
   * Iterations of the shortest path on data[from, to), each priced by the counts of the parse before it (the first by
   * those of `start`): the best parse seen and its bits.
   */
  const refine = (from: number, to: number, start: Lz, iterations: number): { best: Lz; bits: number } => {
    let best = start;
    let bestBits = exactBits(start, 0, start.size);
    histogram(start, 0, start.size, ll, d);
    for (let it = 0; it < iterations; it++) {
      costsOf(ll, d, litCost, lenCost, distCost);
      const cur = new Lz();
      shortestPath(data, m, from, to, litCost, lenCost, distCost, cur);
      const bits = exactBits(cur, 0, cur.size);
      histogram(cur, 0, cur.size, ll, d);
      if (bits < bestBits) {
        bestBits = bits;
        best = cur;
      }
    }
    return { best, bits: bestBits };
  };
  /** One exact-code pass on data[from, to) from parse `best`: the better of the two. */
  const exactPass = (from: number, to: number, best: Lz, bestBits: number): { best: Lz; bits: number } => {
    for (let pass = 0; pass < EXACT; pass++) {
      histogram(best, 0, best.size, ll, d);
      const code = dynamicCode(ll, d);
      for (let i = 0; i < 256; i++) litCost[i] = code.ll[i] || 16;
      for (let L = 3; L <= 258; L++) lenCost[L] = (code.ll[LEN_SYM[L]] || 16) + LEN_EB[L];
      for (let dd = 1; dd <= 32768; dd++) distCost[dd] = (code.dl[DIST_SYM[dd]] || 16) + DEXT[DIST_SYM[dd]];
      const cur = new Lz();
      shortestPath(data, m, from, to, litCost, lenCost, distCost, cur);
      const bits = exactBits(cur, 0, cur.size);
      if (bits >= bestBits) break;
      best = cur;
      bestBits = bits;
    }
    return { best, bits: bestBits };
  };
  for (let b = 0; b + 1 < bytePos.length; b++) {
    const from = bytePos[b];
    const to = bytePos[b + 1];
    // Two starts: the greedy parse, and a greedy parse of long matches only (the cost model then converges far sooner
    // on photo-like data, where the optimum is mostly literals). A few iterations from each; the better goes on.
    const g3 = new Lz();
    greedy(data, m, from, to, g3, 3);
    const g12 = new Lz();
    if (opt.longStart) greedy(data, m, from, to, g12, LONG_START);
    const a = refine(from, to, g3, PROBE);
    const w = opt.longStart ? [a, refine(from, to, g12, PROBE)].reduce((x, y) => (x.bits <= y.bits ? x : y)) : a;
    const r = refine(from, to, w.best, Math.max(0, opt.iterations - PROBE));
    let best = r.best;
    let bestBits = r.bits;
    for (let pass = 0; pass < EXACT; pass++) {
      // A pass priced by the code the best parse would be written with (whole bits, not entropy).
      histogram(best, 0, best.size, ll, d);
      const code = dynamicCode(ll, d);
      for (let i = 0; i < 256; i++) litCost[i] = code.ll[i] || 16;
      for (let L = 3; L <= 258; L++) lenCost[L] = (code.ll[LEN_SYM[L]] || 16) + LEN_EB[L];
      for (let dd = 1; dd <= 32768; dd++) distCost[dd] = (code.dl[DIST_SYM[dd]] || 16) + DEXT[DIST_SYM[dd]];
      const cur = new Lz();
      shortestPath(data, m, from, to, litCost, lenCost, distCost, cur);
      const bits = exactBits(cur, 0, cur.size);
      if (bits >= bestBits) break;
      best = cur;
      bestBits = bits;
    }
    all.append(best);
    blockItems.push(all.size);
  }
  // Split the optimised parse again and write it.
  const fs = splitPoints(all, opt.maxBlocks);
  const bounds = [0, ...fs, all.size];
  // The second split is kept only when it writes fewer bits than the first.
  let total2 = 0;
  for (let i = 0; i + 1 < bounds.length; i++) total2 += exactBits(all, bounds[i], bounds[i + 1]);
  let total1 = 0;
  for (let i = 0; i + 1 < blockItems.length; i++) total1 += exactBits(all, blockItems[i], blockItems[i + 1]);
  let use = total2 < total1 ? bounds : blockItems;
  let cur = all;
  for (let round = 0; round < (opt.polish ?? 0); round++) {
    // Re-parse each block on its own costs, then split the result again.
    const next = new Lz();
    const items: number[] = [0];
    let p = 0;
    for (let i = 0; i + 1 < use.length; i++) {
      const seg = new Lz();
      seg.append(cur, use[i], use[i + 1]);
      let len = 0;
      for (let j = 0; j < seg.size; j++) len += seg.dist[j] === 0 ? 1 : seg.litlen[j];
      const r1 = refine(p, p + len, seg, 1);
      const r2 = exactPass(p, p + len, r1.best, r1.bits);
      next.append(r2.best);
      items.push(next.size);
      p += len;
    }
    let t1 = 0;
    for (let i = 0; i + 1 < items.length; i++) t1 += exactBits(next, items[i], items[i + 1]);
    const f2 = splitPoints(next, opt.maxBlocks);
    const b2 = [0, ...f2, next.size];
    let t2 = 0;
    for (let i = 0; i + 1 < b2.length; i++) t2 += exactBits(next, b2[i], b2[i + 1]);
    cur = next;
    use = t2 < t1 ? b2 : items;
  }
  const w = new Bits(Math.max(1024, n >> 3));
  for (let i = 0; i + 1 < use.length; i++) writeBlock(w, cur, use[i], use[i + 1], i + 2 === use.length);
  return w.bytes();
}

/** The zlib stream (RFC 1950) around a raw deflate stream of data. */
export function zlibOf(raw: Uint8Array, adler: number): Uint8Array {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const e = raw.length + 2;
  out[e] = adler >>> 24;
  out[e + 1] = (adler >>> 16) & 255;
  out[e + 2] = (adler >>> 8) & 255;
  out[e + 3] = adler & 255;
  return out;
}

/** A quick estimate of the deflate size of data in bits, to rank candidate filterings: one shortest path from a greedy parse. */
export function estimateBits(data: Uint8Array, depth: number): number {
  const m = findMatches(data, depth, 258);
  const n = data.length;
  const g = new Lz();
  greedy(data, m, 0, n, g, 3);
  const ll = new Float64Array(288);
  const d = new Float64Array(32);
  const litCost = new Float64Array(256);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(32769);
  const sp = splitPoints(g, 30);
  const bytePos: number[] = [0];
  {
    let p = 0;
    let k = 0;
    for (let i = 0; i < g.size; i++) {
      if (k < sp.length && sp[k] === i) {
        bytePos.push(p);
        k++;
      }
      p += g.dist[i] === 0 ? 1 : g.litlen[i];
    }
    bytePos.push(n);
  }
  let bits = 0;
  let item = 0;
  const bounds = [...sp, g.size];
  for (let b = 0; b + 1 < bytePos.length; b++) {
    histogram(g, item, bounds[b], ll, d);
    item = bounds[b];
    costsOf(ll, d, litCost, lenCost, distCost);
    const cur = new Lz();
    shortestPath(data, m, bytePos[b], bytePos[b + 1], litCost, lenCost, distCost, cur);
    bits += exactBits(cur, 0, cur.size);
  }
  return bits;
}
