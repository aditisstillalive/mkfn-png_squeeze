//! The two hot loops of deflate.ts, compiled to WebAssembly and inlined into core.ts: the binary-tree match finder
//! and the shortest path. Each mirrors its TypeScript twin step for step (same hashes, same tree, same float
//! arithmetic), so the stream is the same bytes either way; only faster. Buffers live in linear memory laid out by
//! the caller, who passes their byte offsets.
#![no_std]

use core::slice::{from_raw_parts, from_raw_parts_mut};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const WINDOW: i32 = 32768;
const MASK: i32 = WINDOW - 1;
const MAX_MATCH: i32 = 258;
const TAIL: u32 = 1 << 24;
const H4: u32 = 18;
const H3: u32 = 15;
const NONE: i32 = -WINDOW - 1;

#[inline(always)]
unsafe fn b(d: *const u8, i: i32) -> u32 {
    *d.add(i as usize) as u32
}

#[inline(always)]
unsafe fn word(d: *const u8, i: i32) -> u32 {
    (d.add(i as usize) as *const u32).read_unaligned()
}

/// Every position's matches as breakpoints (see findMatches in deflate.ts): fills start[0..=n] and pool, and returns
/// the pool's size, or -1 when it would pass `cap` entries.
#[no_mangle]
pub unsafe extern "C" fn find_matches(
    data: *const u8,
    n: i32,
    depth: i32,
    nice: i32,
    stride: i32,
    head4: *mut i32,
    head3: *mut i32,
    child: *mut i32,
    start: *mut u32,
    pool: *mut u32,
    cap: i32,
) -> i32 {
    let head4 = from_raw_parts_mut(head4, 1 << H4);
    let head3 = from_raw_parts_mut(head3, 1 << H3);
    let child = from_raw_parts_mut(child, 2 * WINDOW as usize);
    let start = from_raw_parts_mut(start, n as usize + 1);
    let pool = from_raw_parts_mut(pool, cap as usize);
    head4.fill(NONE);
    head3.fill(NONE);
    child.fill(0);
    let mut np: i32 = 0;
    let mut skip: i32 = 0;
    let mut skip_len: i32 = 0;
    let mut skip_dist: i32 = 0;
    let mut k_dist: i32 = 0;
    let mut k_end: i32 = 0;
    macro_rules! put {
        ($v:expr) => {{
            if np == cap {
                return -1;
            }
            *pool.get_unchecked_mut(np as usize) = $v;
            np += 1;
        }};
    }
    let mut pos: i32 = 0;
    while pos < n {
        *start.get_unchecked_mut(pos as usize) = np as u32;
        let max_len = if n - pos < MAX_MATCH { n - pos } else { MAX_MATCH };
        let interior = skip > 0;
        let flag = if interior && (stride == 0 || pos % stride != 0) { TAIL } else { 0 };
        if interior {
            skip -= 1;
            skip_len -= 1;
        }
        if max_len < 4 {
            if max_len == 3 {
                let h3 = (((b(data, pos) << 16) | (b(data, pos + 1) << 8) | b(data, pos + 2)).wrapping_mul(0x9e3779b1)) >> (32 - H3);
                let c3 = *head3.get_unchecked(h3 as usize);
                if c3 >= 0 && pos - c3 <= WINDOW && b(data, c3) == b(data, pos) && b(data, c3 + 1) == b(data, pos + 1) && b(data, c3 + 2) == b(data, pos + 2) {
                    put!(flag | (3 << 15) | (pos - c3 - 1) as u32);
                }
            }
            pos += 1;
            continue;
        }
        let cutoff = pos - WINDOW;
        let h3 = (((b(data, pos) << 16) | (b(data, pos + 1) << 8) | b(data, pos + 2)).wrapping_mul(0x9e3779b1)) >> (32 - H3);
        let c3 = *head3.get_unchecked(h3 as usize);
        *head3.get_unchecked_mut(h3 as usize) = pos;
        let mut best: i32 = 2;
        if !interior && c3 > cutoff && c3 >= 0 && b(data, c3) == b(data, pos) && b(data, c3 + 1) == b(data, pos + 1) && b(data, c3 + 2) == b(data, pos + 2) {
            best = 3;
            put!((3 << 15) | (pos - c3 - 1) as u32);
        }
        let w = u32::from_be_bytes([*data.add(pos as usize), *data.add(pos as usize + 1), *data.add(pos as usize + 2), *data.add(pos as usize + 3)]);
        let h4 = w.wrapping_mul(0x9e3779b1) >> (32 - H4);
        let mut cur = *head4.get_unchecked(h4 as usize);
        *head4.get_unchecked_mut(h4 as usize) = pos;
        let mut lt_slot = (2 * (pos & MASK)) as usize;
        let mut gt_slot = lt_slot + 1;
        let nice_here = if nice < max_len { nice } else { max_len };
        if cur <= cutoff {
            *child.get_unchecked_mut(lt_slot) = NONE;
            *child.get_unchecked_mut(gt_slot) = NONE;
            if interior && skip_len >= 3 {
                put!(TAIL | ((skip_len as u32) << 15) | (skip_dist - 1) as u32);
            }
            pos += 1;
            continue;
        }
        let mut best_lt: i32 = 0;
        let mut best_gt: i32 = 0;
        let mut len: i32 = 0;
        let mut left = depth;
        loop {
            if b(data, cur + len) == b(data, pos + len) {
                len += 1;
                let dist = pos - cur;
                if dist == k_dist && k_end - pos > len {
                    len = if k_end - pos < max_len { k_end - pos } else { max_len };
                }
                while len + 4 <= max_len && word(data, cur + len) == word(data, pos + len) {
                    len += 4;
                }
                while len < max_len && b(data, cur + len) == b(data, pos + len) {
                    len += 1;
                }
                if len >= 32 && (dist != k_dist || pos + len > k_end) {
                    k_dist = dist;
                    k_end = pos + len;
                }
                if len > best {
                    best = len;
                    put!(flag | ((len as u32) << 15) | (pos - cur - 1) as u32);
                }
                if len >= nice_here {
                    let cs = (2 * (cur & MASK)) as usize;
                    *child.get_unchecked_mut(lt_slot) = *child.get_unchecked(cs);
                    *child.get_unchecked_mut(gt_slot) = *child.get_unchecked(cs + 1);
                    break;
                }
            }
            if b(data, cur + len) < b(data, pos + len) {
                *child.get_unchecked_mut(lt_slot) = cur;
                lt_slot = (2 * (cur & MASK) + 1) as usize;
                cur = *child.get_unchecked(lt_slot);
                best_lt = len;
                if best_gt < len {
                    len = best_gt;
                }
            } else {
                *child.get_unchecked_mut(gt_slot) = cur;
                gt_slot = (2 * (cur & MASK)) as usize;
                cur = *child.get_unchecked(gt_slot);
                best_gt = len;
                if best_lt < len {
                    len = best_lt;
                }
            }
            left -= 1;
            if cur <= cutoff || left == 0 {
                *child.get_unchecked_mut(lt_slot) = NONE;
                *child.get_unchecked_mut(gt_slot) = NONE;
                break;
            }
        }
        if interior && skip_len > best && skip_len >= 3 {
            put!(TAIL | ((skip_len as u32) << 15) | (skip_dist - 1) as u32);
        }
        if best >= nice {
            skip = best - 1;
            skip_len = best;
            skip_dist = (*pool.get_unchecked(np as usize - 1) & 0x7fff) as i32 + 1;
        }
        pos += 1;
    }
    *start.get_unchecked_mut(n as usize) = np as u32;
    np
}

/// The shortest path over data[from, to) (see shortestPath in deflate.ts): fills cost[0..=N], plen and pdist.
#[no_mangle]
pub unsafe extern "C" fn shortest_path(
    data: *const u8,
    start: *const u32,
    pool: *const u32,
    from: i32,
    to: i32,
    lit_cost: *const f64,
    len_cost: *const f64,
    dist_cost: *const f64,
    cost: *mut f64,
    plen: *mut u16,
    pdist: *mut u16,
) {
    let nn = (to - from) as usize;
    let cost = from_raw_parts_mut(cost, nn + 1);
    let plen = from_raw_parts_mut(plen, nn + 1);
    let pdist = from_raw_parts_mut(pdist, nn + 1);
    let lit_cost = from_raw_parts(lit_cost, 256);
    let len_cost = from_raw_parts(len_cost, 259);
    let dist_cost = from_raw_parts(dist_cost, 32769);
    cost.fill(f64::INFINITY);
    cost[0] = 0.0;
    for i in 0..nn {
        let c = *cost.get_unchecked(i);
        let pos = from as usize + i;
        let t = c + *lit_cost.get_unchecked(*data.add(pos) as usize);
        if t < *cost.get_unchecked(i + 1) {
            *cost.get_unchecked_mut(i + 1) = t;
            *plen.get_unchecked_mut(i + 1) = 1;
        }
        let e = *start.add(pos + 1) as usize;
        let mut prev_len: usize = 2;
        let room = nn - i;
        let mut k = *start.add(pos) as usize;
        while k < e {
            let v = *pool.add(k);
            let l_full = ((v >> 15) & 511) as usize;
            let d = ((v & 0x7fff) + 1) as usize;
            let lmax = if l_full < room { l_full } else { room };
            let dc = c + *dist_cost.get_unchecked(d);
            let mut l = if v & TAIL != 0 { if lmax < 3 { 3 } else { lmax } } else { prev_len + 1 };
            while l <= lmax {
                let tt = dc + *len_cost.get_unchecked(l);
                if tt < *cost.get_unchecked(i + l) {
                    *cost.get_unchecked_mut(i + l) = tt;
                    *plen.get_unchecked_mut(i + l) = l as u16;
                    *pdist.get_unchecked_mut(i + l) = d as u16;
                }
                l += 1;
            }
            if l_full >= room {
                break;
            }
            prev_len = l_full;
            k += 1;
        }
    }
}
