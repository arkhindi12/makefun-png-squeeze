// png-squeeze-01 entry: lossless PNG recompressor for 1280x720 screenshots.
// Node 22 runs `node /bot/main.ts`. Reads /input/<id>/image.png (or
// MAKEFUN_INPUT_DIR), writes /output/<id>/image.png (or MAKEFUN_OUTPUT_DIR).
// Deterministic: no clock, no randomness, no environment-dependent choices.
// Per image: screen every lossless form + per-row filter (lib/screen.mjs),
// then re-encode the winner's filtered data with the optimal-parse DEFLATE
// (lib/deflate.mjs), falling back to zlib level 9 when that is not smaller.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, constants } from 'node:zlib';
import { decodePng, pngOfForm } from './lib/png.mjs';
import { screen } from './lib/screen.mjs';
import { deflateOptimal } from './lib/deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const win = screen(image.rgba, image.width, image.height);
  // Best of: optimal-parse deflate, zlib level 9, zlib level 6 (screen).
  const z9 = deflateSync(win.data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const z9b = new Uint8Array(z9.buffer, z9.byteOffset, z9.length);
  let idat = deflateOptimal(win.data);
  if (idat === null || idat.length >= z9b.length) idat = z9b.length < win.zlib.length ? z9b : win.zlib;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, win.form, idat));
}
