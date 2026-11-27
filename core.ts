// The WebAssembly core (wasm/src/lib.rs, inlined by wasm/build.sh): the match finder and the shortest path, the same
// steps as their TypeScript twins in deflate.ts, in linear memory laid out here.
import { CORE_WASM } from './core-wasm.ts';

type Exports = {
  memory: WebAssembly.Memory;
  __heap_base: WebAssembly.Global;
  find_matches(data: number, n: number, depth: number, nice: number, stride: number, head4: number, head3: number, child: number, start: number, pool: number, cap: number): number;
  shortest_path(data: number, start: number, pool: number, from: number, to: number, lit: number, len: number, dist: number, cost: number, plen: number, pdist: number): void;
};
const ex = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(CORE_WASM, 'base64')), {}).exports as unknown as Exports;

const align = (x: number): number => (x + 7) & ~7;

/** Byte offsets of the buffers for data of n bytes and a pool of cap entries; memory grown to hold them. */
type Layout = { n: number; cap: number; data: number; head4: number; head3: number; child: number; lit: number; len: number; dist: number; start: number; cost: number; plen: number; pdist: number; pool: number };

function layout(n: number, cap: number): Layout {
  let o = align(ex.__heap_base.value as number);
  const take = (bytes: number): number => {
    const at = o;
    o = align(o + bytes);
    return at;
  };
  const l: Layout = {
    n,
    cap,
    data: take(n + 8),
    head4: take(4 << 18),
    head3: take(4 << 15),
    child: take(8 * 32768),
    lit: take(256 * 8),
    len: take(259 * 8),
    dist: take(32769 * 8),
    start: take(4 * (n + 1)),
    cost: take(8 * (n + 1)),
    plen: take(2 * (n + 1)),
    pdist: take(2 * (n + 1)),
    pool: take(4 * cap),
  };
  const need = o - ex.memory.buffer.byteLength;
  if (need > 0) ex.memory.grow(Math.ceil(need / 65536));
  return l;
}

/** The match cache in linear memory: start and pool are views of it, valid until the next findMatches. */
export type CoreMatches = { start: Uint32Array; pool: Uint32Array; core: Layout };

let current: Layout | null = null;

export function coreFindMatches(data: Uint8Array, depth: number, nice: number, stride: number): CoreMatches {
  const n = data.length;
  let cap = Math.max(1024, 2 * n);
  for (;;) {
    const l = layout(n, cap);
    new Uint8Array(ex.memory.buffer, l.data, n).set(data);
    const np = ex.find_matches(l.data, n, depth, nice, stride, l.head4, l.head3, l.child, l.start, l.pool, cap);
    if (np >= 0) {
      current = l;
      return { start: new Uint32Array(ex.memory.buffer, l.start, n + 1), pool: new Uint32Array(ex.memory.buffer, l.pool, np), core: l };
    }
    cap *= 2;
  }
}

/** The shortest path's back links (plen, pdist) over data[from, to), the data and matches those of the last find. */
export function coreShortestPath(m: CoreMatches, from: number, to: number, litCost: Float64Array, lenCost: Float64Array, distCost: Float64Array): { plen: Uint16Array; pdist: Uint16Array } {
  const l = m.core;
  if (l !== current) throw new Error('core: matches are not the current ones');
  const buf = ex.memory.buffer;
  new Float64Array(buf, l.lit, 256).set(litCost);
  new Float64Array(buf, l.len, 259).set(lenCost);
  new Float64Array(buf, l.dist, 32769).set(distCost);
  ex.shortest_path(l.data, l.start, l.pool, from, to, l.lit, l.len, l.dist, l.cost, l.plen, l.pdist);
  const N = to - from;
  return { plen: new Uint16Array(buf, l.plen, N + 1), pdist: new Uint16Array(buf, l.pdist, N + 1) };
}
