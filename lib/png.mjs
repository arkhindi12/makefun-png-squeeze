// PNG decode (input) + PNG write (output) for png-squeeze-01.
// Input: stored RGBA PNGs (colour type 6, 8-bit). Decoder is general: any
// colour type 0/2/3/4/6, bit depth 8, non-interlaced, all five filters.
// Output: bit depth 8, non-interlaced, chunks IHDR, PLTE?, tRNS?, IDAT, IEND
// only, one zlib stream in a single IDAT chunk — exactly what the checker reads.
import { inflateSync } from 'node:zlib';

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf, start = 0, end = buf.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return { ok: false, why: 'not a PNG signature' };
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colourType = 0, interlace = 0;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = (bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      bitDepth = data[8]; colourType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8) return { ok: false, why: `bit depth ${bitDepth}, not 8` };
  if (interlace !== 0) return { ok: false, why: 'interlaced' };
  if (![0, 2, 3, 4, 6].includes(colourType)) return { ok: false, why: `colour type ${colourType}` };
  const total = idat.reduce((s, c) => s + c.length, 0);
  const stream = new Uint8Array(total);
  let at = 0;
  for (const c of idat) { stream.set(c, at); at += c.length; }
  let raw;
  try { raw = inflateSync(stream); } catch (e) { return { ok: false, why: `zlib inflate failed: ${e.message}` }; }
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) return { ok: false, why: `inflated ${raw.length} bytes, expected ${height * (stride + 1)}` };
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    if (f === 0) cur.set(row);
    else if (f === 1) { for (let i = 0; i < stride; i++) cur[i] = (row[i] + (i >= ch ? cur[i - ch] : 0)) & 0xff; }
    else if (f === 2) { for (let i = 0; i < stride; i++) cur[i] = (row[i] + (prev ? prev[i] : 0)) & 0xff; }
    else if (f === 3) { for (let i = 0; i < stride; i++) { const a = i >= ch ? cur[i - ch] : 0; const b = prev ? prev[i] : 0; cur[i] = (row[i] + ((a + b) >> 1)) & 0xff; } }
    else if (f === 4) { for (let i = 0; i < stride; i++) { const a = i >= ch ? cur[i - ch] : 0; const b = prev ? prev[i] : 0; const c = i >= ch && prev ? prev[i - ch] : 0; cur[i] = (row[i] + paeth(a, b, c)) & 0xff; } }
    else return { ok: false, why: `filter ${f} on row ${y}` };
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) { for (let i = 0, d = 0; i < samples.length; i += 3, d += 4) { rgba[d] = samples[i]; rgba[d + 1] = samples[i + 1]; rgba[d + 2] = samples[i + 2]; rgba[d + 3] = 255; } }
  else if (colourType === 0) { for (let i = 0, d = 0; i < samples.length; i++, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = 255; } }
  else if (colourType === 4) { for (let i = 0, d = 0; i < samples.length; i += 2, d += 4) { rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[i]; rgba[d + 3] = samples[i + 1]; } }
  else { // palette
    const n = plte.length / 3;
    const alpha = new Uint8Array(n).fill(255);
    if (trns) for (let i = 0; i < trns.length && i < n; i++) alpha[i] = trns[i];
    for (let i = 0, d = 0; i < samples.length; i++, d += 4) {
      const p = samples[i];
      rgba[d] = plte[p * 3]; rgba[d + 1] = plte[p * 3 + 1]; rgba[d + 2] = plte[p * 3 + 2]; rgba[d + 3] = alpha[p];
    }
  }
  return { ok: true, width, height, rgba };
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1); out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

/** Assemble a PNG: chunks IHDR, PLTE?, tRNS?, IDAT (one zlib stream), IEND. */
export function pngOfForm(width, height, form, idat) {
  const parts = [new Uint8Array(SIGNATURE), chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
