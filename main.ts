// png-squeeze entry: re-encodes each screenshot /input/<id>/image.png losslessly as the smallest PNG it finds and
// writes /output/<id>/image.png. Deterministic: every search is bounded by work, never by the clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeToRgba } from './png.ts';
import { plainPng, squeeze } from './squeeze.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** True when the PNG decodes back to exactly these pixels. */
function exact(png: Uint8Array, rgba: Uint8Array): boolean {
  try {
    return Buffer.compare(decodeToRgba(png).rgba, rgba) === 0;
  } catch {
    return false;
  }
}

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodeToRgba(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  let out: Uint8Array | null = null;
  try {
    out = squeeze(rgba, width, height);
  } catch {
    out = null;
  }
  if (out === null || !exact(out, rgba)) out = plainPng(rgba, width, height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), out);
}
