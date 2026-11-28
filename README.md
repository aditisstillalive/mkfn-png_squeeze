# mkfn-png_squeeze

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/aditisstillalive/mkfn-png_squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/aditisstillalive/mkfn-png_squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for the make.fun bounty *Squeeze screenshots into the smallest PNG* (png-squeeze-01-run-20261127).

`main.ts` (Node 22, no dependencies; an inlined WebAssembly core) re-encodes each 1280x720 screenshot under `/input/<id>/image.png` losslessly
as the smallest PNG it can find and writes it to `/output/<id>/image.png`.

## How it works

- **Colour form** (`squeeze.ts`): a palette (transparent entries first) when the image has at most 256 colours and is
  not opaque grey; grey (type 0) for opaque grey; otherwise RGB or RGBA.
- **Row filters**: palette indices screen unfiltered rows and brute force weighed toward unfiltered rows at 90, 80, 70
  (on one drawn flat screenshot 21% smaller than unfiltered); the best three by a quick estimate are ranked by a light
  deflate pass and the best written. Other forms screen four choices by zlib at level 6:
  every row unfiltered, per-row brute force (each row's five filters compressed by zlib after the 32 KiB before it), and
  the same brute force with the unfiltered row weighed at 0.7 or 0.5 (keeps rows unfiltered where the image repeats
  across rows). On drawn screenshots no other choice (fixed Sub/Up/Average/Paeth, minimum sum) ever won. zlib only screens:
  every candidate within 3% of zlib's best is ranked by an estimate of this entry's own deflate (one shortest path
  on every other 24-row band), since zlib and the optimal parser disagree by up to 3% on which filtering is smaller.
- **Deflate** (`deflate.ts`, written for this entry): an optimal-parsing encoder in the manner of zopfli.
  - A binary-tree match finder (as libdeflate's) caches every position's matches once. Inside a long (258-byte) match
    the positions still enter the tree, and their matches are kept as full-length-only edges, so the parse stays cheap.
  - Blocks are split on a greedy parse with prefix-sum histograms every 8 items (a narrowing search on an entropy
    estimate, each split accepted on real code sizes; up to 30 blocks), then each block's parse is the
    shortest path under a bit-cost model, iterated. Two starts are probed (a greedy parse and a greedy parse of long
    matches only, which converges far faster on photo-like data) and the better one is refined, then one last pass is
    priced by the block's actual Huffman code lengths. Every eighth position inside a long match keeps all its match
    lengths (so the parse can end a long match there), and the final blocks are re-parsed on their own costs and split
    again. Effort follows the points per second: grey images (a byte a pixel) get the most passes, palettes a little
    less, RGB/RGBA four iterations and two re-parse rounds.
  - Code lengths are length-limited (Huffman, package-merge when past 15 bits), with zopfli's run-length-friendly
    variant and the cheapest of the eight header encodings; fixed codes are used when smaller.
- **WebAssembly core** (`wasm/src/lib.rs`, built by `wasm/build.sh` into `core-wasm.ts`, loaded by `core.ts`): the match
  finder and the shortest path, written for this entry in Rust (no dependencies, `no_std`) as step-for-step twins of
  the TypeScript ones in `deflate.ts`, so the output is the same bytes either way (`setCore(false)` runs the
  TypeScript), with the shortest path about five times faster.
- **Safety**: every output is decoded and compared with the input pixels; on any mismatch the image is written as a
  plain RGBA/Paeth/zlib PNG instead.

Everything is bounded by work, never by the clock, so two runs write the same bytes. About 40 s for a set of 8 on a
2016 laptop core.

License: MIT.
