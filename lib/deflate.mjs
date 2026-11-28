// Optimal-parse DEFLATE encoder (zopfli-style, single-threaded, deterministic).
// Pure JS, no dependencies. Input: filtered PNG scanline data; output: a zlib
// stream (2-byte header + deflate blocks + adler32). Each block (<=128 KiB)
// is parsed by shortest-path DP over literal/match costs, first with fixed
// Huffman costs, then once more with dynamic Huffman costs from the first
// pass; the smaller of the fixed/dynamic encodings is kept. No clock, no
// randomness: identical input bytes always produce identical output bytes.
import { deflateSync } from 'node:zlib';

const WSIZE = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;
// Tunables (bench only; hardcoded constants, never read from the
// environment, so both grading executions behave identically).
export const OPTS = { chainLimit: 128, iterations: 2, blockSize: 131072 };

// Length codes: [extraBits, baseLength] for symbols 257..285.
const LEN_CODE = [
  [0, 3], [0, 4], [0, 5], [0, 6], [0, 7], [0, 8], [0, 9], [0, 10],
  [1, 11], [1, 13], [1, 15], [1, 17], [2, 19], [2, 23], [2, 27], [2, 31],
  [3, 35], [3, 43], [3, 51], [3, 59], [4, 67], [4, 83], [4, 99], [4, 115],
  [5, 131], [5, 163], [5, 195], [5, 227], [0, 258],
];
// Lengths at which the length code changes (plus the maximum): the only
// match lengths worth trying in the DP (cost is stepwise constant between).
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
// Distance codes: [extraBits, baseDist] for symbols 0..29.
const DIST_CODE = [
  [0, 1], [0, 2], [0, 3], [0, 4], [1, 5], [1, 7], [2, 9], [2, 13],
  [3, 17], [3, 25], [4, 33], [4, 49], [5, 65], [5, 97], [6, 129], [6, 193],
  [7, 257], [7, 385], [8, 513], [8, 769], [9, 1025], [9, 1537], [10, 2049],
  [10, 3073], [11, 4097], [11, 6145], [12, 8193], [12, 12289], [13, 16385], [13, 24577],
];
const LEN_SYM = new Uint8Array(259); // length -> symbol-257
const DIST_SYM = new Uint16Array(WSIZE + 1); // distance -> symbol
for (let s = 0; s < 29; s++) { const [e, b] = LEN_CODE[s]; for (let l = b; l < b + (1 << e) && l <= 258; l++) LEN_SYM[l] = s; }
for (let s = 0; s < 30; s++) { const [e, b] = DIST_CODE[s]; for (let d = b; d < b + (1 << e) && d <= WSIZE; d++) DIST_SYM[d] = s; }

const FIXED_LITLEN = new Uint8Array(288);
const FIXED_DIST = new Uint8Array(30);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
for (let i = 0; i < 30; i++) FIXED_DIST[i] = 5;

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// ---------- bit writer ----------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, len) {
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  // Write a Huffman code (codes are stored MSB-first, emitted MSB-first).
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return new Uint8Array(this.bytes);
  }
  /** Total bits written so far (including the unflushed partial byte). */
  bitLength() { return this.bytes.length * 8 + this.nbits; }
  /** Snapshot the current position for a later restore (try another encoding).
   *  The byte array is copied: a restore may need to go back to a LATER
   *  mark than an earlier restore truncated to. */
  mark() { return { bytes: this.bytes.slice(), acc: this.acc, nbits: this.nbits }; }
  restore(m) { this.bytes = m.bytes.slice(); this.acc = m.acc; this.nbits = m.nbits; }
}

function adler32(data) {
  let a = 1, b = 0;
  const MOD = 65521;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------- Huffman code construction ----------
// Build canonical code lengths from frequencies (heap Huffman). Returns
// Uint8Array of lengths, or null when some length would exceed 15 (caller
// then falls back to fixed Huffman for the block).
function huffmanLengths(freq, maxLen = 15) {
  const n = freq.length;
  const len = new Uint8Array(n);
  const heapF = [], heapT = [], heapN = [];
  let hsize = 0;
  const push = (f, t, node) => {
    heapF[hsize] = f; heapT[hsize] = t; heapN[hsize] = node;
    let i = hsize++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] < heapF[i] || (heapF[p] === heapF[i] && heapT[p] <= heapT[i])) break;
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      [heapT[p], heapT[i]] = [heapT[i], heapT[p]];
      [heapN[p], heapN[i]] = [heapN[i], heapN[p]];
      i = p;
    }
  };
  const pop = () => {
    const f = heapF[0], t = heapT[0], node = heapN[0];
    hsize--;
    if (hsize > 0) {
      heapF[0] = heapF[hsize]; heapT[0] = heapT[hsize]; heapN[0] = heapN[hsize];
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < hsize && (heapF[l] < heapF[m] || (heapF[l] === heapF[m] && heapT[l] < heapT[m]))) m = l;
        if (r < hsize && (heapF[r] < heapF[m] || (heapF[r] === heapF[m] && heapT[r] < heapT[m]))) m = r;
        if (m === i) break;
        [heapF[m], heapF[i]] = [heapF[i], heapF[m]];
        [heapT[m], heapT[i]] = [heapT[i], heapT[m]];
        [heapN[m], heapN[i]] = [heapN[i], heapN[m]];
        i = m;
      }
    }
    return [f, t, node];
  };
  const left = new Int32Array(2 * n);
  const right = new Int32Array(2 * n);
  let nodes = n, symbols = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) { push(freq[s], s, s); symbols++; }
  if (symbols === 0) return len;
  if (symbols === 1) {
    for (let s = 0; s < n; s++) if (freq[s] > 0) len[s] = 1;
    return len;
  }
  while (hsize > 1) {
    const [f1, , n1] = pop();
    const [f2, , n2] = pop();
    left[nodes] = n1; right[nodes] = n2;
    push(f1 + f2, nodes, nodes);
    nodes++;
  }
  const root = heapN[0];
  const stack = [[root, 0]];
  let maxDepth = 0;
  while (stack.length) {
    const [node, d] = stack.pop();
    if (node < n) { len[node] = d; if (d > maxDepth) maxDepth = d; }
    else { stack.push([left[node], d + 1]); stack.push([right[node], d + 1]); }
  }
  if (maxDepth > maxLen) return null;
  return len;
}

function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths, 1);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return codes;
}

// Canonical fixed-Huffman codes (RFC 1951 §3.2.6).
const FIXED_LIT_CODES = canonicalCodes(FIXED_LITLEN);
const FIXED_DIST_CODES = canonicalCodes(FIXED_DIST);

// ---------- match finder (hash chains, per block) ----------
function hash3(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 32767;
}

class Matcher {
  constructor(data, start, end) {
    this.d = data; this.start = start; this.end = end;
    this.head = new Int32Array(32768).fill(-1);
    this.prev = new Int32Array(end - start);
    this.chainLimit = OPTS.chainLimit;
    this.sublen = new Int32Array(259); // sublen[L] = smallest distance of a match of length >= L
    // Unaligned-safe 32-bit view for fast match-length measurement.
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }
  insert(pos) {
    const rel = pos - this.start;
    if (pos + 2 >= this.end) return;
    const h = hash3(this.d, pos);
    this.prev[rel] = this.head[h];
    this.head[h] = rel;
  }
  // Length of the match between cpos and pos, capped at `limit`, measured
  // 4 bytes at a time (then byte by byte for the tail).
  matchLen(cpos, pos, limit) {
    const d = this.d, v = this.view;
    let l = 0;
    const end4 = limit - 3;
    while (l < end4 && v.getUint32(cpos + l, true) === v.getUint32(pos + l, true)) l += 4;
    while (l < limit && d[cpos + l] === d[pos + l]) l++;
    return l;
  }
  // Longest match at pos, plus for every length L the smallest distance of
  // a match of length >= L (zopfli-style `sublen`: a slightly shorter
  // match at a much nearer distance is often cheaper than the longest
  // match far away). Candidates are visited nearest-first, so the first
  // candidate covering a length gives its smallest distance.
  // Returns { len, sublen } with sublen[3..len] filled.
  longest(pos, maxLen) {
    const d = this.d, end = this.end;
    const sublen = this.sublen;
    sublen.fill(0);
    if (pos + MIN_MATCH > end) return { len: 0, sublen };
    const maxDist = Math.min(pos - this.start, WSIZE);
    if (maxDist < 1) return { len: 0, sublen };
    const h = hash3(d, pos);
    let cand = this.head[h];
    let chain = 0;
    const limit = Math.min(maxLen, end - pos);
    let best = 0;
    while (cand >= 0 && chain++ < this.chainLimit) {
      const cpos = this.start + cand;
      const dist = pos - cpos;
      if (dist > maxDist) break;
      // Quick reject: this candidate cannot beat the best length found.
      if (best > 0 && d[cpos + best] !== d[pos + best]) { cand = this.prev[cand]; continue; }
      const l = this.matchLen(cpos, pos, limit);
      if (l > best) {
        for (let L = best + 1; L <= l; L++) sublen[L] = dist;
        best = l;
        if (l >= limit) break;
      }
      cand = this.prev[cand];
    }
    return { len: best, sublen };
  }
}

// ---------- optimal parse (DP) ----------
// Scratch buffers reused across blocks (avoids repeated multi-MB
// allocation, which balloons V8's heap toward the 512 MiB container
// limit). Single-threaded, no reentrancy: safe to share.
const scratch = { cost: null, choiceLen: null, choiceDist: null, litCost: null, lenCost: null, distCost: null, opIsMatch: null, opA: null, opB: null };
function ensureScratch(n) {
  if (scratch.cost === null || scratch.cost.length < n + 1) {
    scratch.cost = new Float64Array(n + 1);
    scratch.choiceLen = new Int32Array(n + 1);
    scratch.choiceDist = new Int32Array(n + 1);
    scratch.opIsMatch = new Uint8Array(n + 1);
    scratch.opA = new Int32Array(n + 1);
    scratch.opB = new Int32Array(n + 1);
  }
  if (scratch.litCost === null) {
    scratch.litCost = new Float64Array(256);
    scratch.lenCost = new Float64Array(259);
    scratch.distCost = new Float64Array(WSIZE + 1);
  }
}

// litLen/distLen are code lengths; a length of 0 means "unused by the
// pass that built them" and is charged a 15-bit penalty so the DP can
// still use the symbol (the final lengths are rebuilt from the DP's ops).
// Returns ops as typed arrays in REVERSE order (backtrack order):
// { count, isMatch, a, b } — iterate k = count-1 .. 0 for forward order;
// a[k] is the literal byte or the match length, b[k] the match distance.
function parseBlock(data, start, end, litLen, distLen) {
  const n = end - start;
  ensureScratch(n);
  const cost = scratch.cost, choiceLen = scratch.choiceLen, choiceDist = scratch.choiceDist;
  cost.fill(Infinity, 0, n + 1);
  choiceLen.fill(0, 0, n + 1);
  choiceDist.fill(0, 0, n + 1);
  cost[0] = 0;
  const litCost = scratch.litCost, lenCost = scratch.lenCost, distCost = scratch.distCost;
  for (let i = 0; i < 256; i++) litCost[i] = litLen[i] || 15;
  for (let l = 3; l <= 258; l++) { const s = LEN_SYM[l]; lenCost[l] = (litLen[257 + s] || 15) + LEN_CODE[s][0]; }
  for (let d = 1; d <= WSIZE; d++) { const s = DIST_SYM[d]; distCost[d] = (distLen[s] || 15) + DIST_CODE[s][0]; }
  const endCost = litLen[256] || 15;

  const m = new Matcher(data, start, end);
  for (let i = 0; i < n; i++) {
    if (cost[i] === Infinity) { m.insert(start + i); continue; }
    const pos = start + i;
    const maxLen = Math.min(MAX_MATCH, end - pos);
    const match = maxLen >= MIN_MATCH ? m.longest(pos, maxLen) : { len: 0, sublen: null };
    m.insert(pos);
    const base = cost[i];
    const lc = base + litCost[data[pos]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; choiceDist[i + 1] = 0; }
    if (match.len >= MIN_MATCH) {
      // Matches: only lengths where the length code changes, plus the
      // longest — each at its own smallest distance (sublen).
      for (const L of LEN_BOUNDS) {
        if (L > match.len) break;
        const c = base + lenCost[L] + distCost[match.sublen[L]];
        if (c < cost[i + L]) { cost[i + L] = c; choiceLen[i + L] = L; choiceDist[i + L] = match.sublen[L]; }
      }
      if (!LEN_BOUNDS.includes(match.len)) {
        const c = base + lenCost[match.len] + distCost[match.sublen[match.len]];
        if (c < cost[i + match.len]) { cost[i + match.len] = c; choiceLen[i + match.len] = match.len; choiceDist[i + match.len] = match.sublen[match.len]; }
      }
    }
  }
  cost[n] += endCost;
  const isMatch = scratch.opIsMatch, a = scratch.opA, b = scratch.opB;
  let count = 0, i = n;
  while (i > 0) {
    const L = choiceLen[i];
    if (L === 0) { isMatch[count] = 0; a[count] = data[start + i - 1]; b[count] = 0; count++; i -= 1; }
    else { isMatch[count] = 1; a[count] = L; b[count] = choiceDist[i]; count++; i -= L; }
  }
  return { count, isMatch, a, b, cost: cost[n] };
}

// ---------- block encoding ----------
function writeOps(bw, ops, litCodes, litLen, distCodes, distLen) {
  for (let k = ops.count - 1; k >= 0; k--) {
    if (!ops.isMatch[k]) {
      const lit = ops.a[k];
      bw.writeCode(litCodes[lit], litLen[lit]);
    } else {
      const len = ops.a[k], dist = ops.b[k];
      const ls = LEN_SYM[len];
      const sym = 257 + ls;
      bw.writeCode(litCodes[sym], litLen[sym]);
      bw.write(len - LEN_CODE[ls][1], LEN_CODE[ls][0]);
      const ds = DIST_SYM[dist];
      bw.writeCode(distCodes[ds], distLen[ds]);
      bw.write(dist - DIST_CODE[ds][1], DIST_CODE[ds][0]);
    }
  }
  bw.writeCode(litCodes[256], litLen[256]);
}

function opsFrequencies(ops) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  for (let k = ops.count - 1; k >= 0; k--) {
    if (!ops.isMatch[k]) litFreq[ops.a[k]]++;
    else { litFreq[257 + LEN_SYM[ops.a[k]]]++; distFreq[DIST_SYM[ops.b[k]]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// Complete prefix-code lengths for `freq` with every length <= maxLen,
// assigned by frequency rank (most frequent = shortest). Used as a
// fallback when heap Huffman exceeds maxLen: a flat assignment would be
// an INCOMPLETE code (Kraft < 1), which zlib rejects, so lengths are
// built by splitting leaves of a complete tree (Kraft == 1 always).
function completeLengths(freq, maxLen) {
  const n = freq.length;
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  used.sort((a, b) => freq[b] - freq[a] || a - b);
  const len = new Uint8Array(n);
  if (used.length === 0) return len;
  if (used.length === 1) { len[used[0]] = 1; return len; }
  // Complete tree: lengths 1..maxLen-1 plus two of maxLen (Kraft == 1).
  const mult = [];
  for (let l = 1; l < maxLen; l++) mult.push(l);
  mult.push(maxLen, maxLen);
  while (mult.length < used.length) {
    // Split the longest length below maxLen into two of length+1.
    let idx = -1;
    for (let i = mult.length - 1; i >= 0; i--) if (mult[i] < maxLen) { idx = i; break; }
    if (idx < 0) return null; // more symbols than a depth-maxLen tree holds
    const l = mult[idx];
    mult.splice(idx, 1, l + 1, l + 1);
  }
  mult.sort((a, b) => a - b);
  used.forEach((s, i) => { len[s] = mult[i]; });
  return len;
}

function writeDynamicBlock(bw, isFinal, ops, litLen, distLen) {
  let hlit = 29; // litlen symbols 0..256+hlit; 29 keeps symbol 285 (len 258)
  while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const litCount = 257 + hlit;
  const lens = [];
  for (let i = 0; i < litCount; i++) lens.push(litLen[i]);
  for (let i = 0; i <= hdist; i++) lens.push(distLen[i]);
  const toks = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    const orig = run;
    if (v === 0) {
      while (run >= 11) { const take = Math.min(run, 138); toks.push([18, 7, take - 11]); run -= take; }
      if (run >= 3) { toks.push([17, 3, run - 3]); run = 0; }
      while (run > 0) { toks.push([0, 0, 0]); run--; }
    } else {
      toks.push([v, 0, 0]); run--;
      while (run >= 3) { const take = Math.min(run, 6); toks.push([16, 2, take - 3]); run -= take; }
      while (run > 0) { toks.push([v, 0, 0]); run--; }
    }
    i += orig;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of toks) clFreq[s]++;
  let clLen = huffmanLengths(clFreq, 7);
  if (clLen === null) clLen = completeLengths(clFreq, 7);
  if (clLen === null) return false; // cannot write a valid dynamic header
  const clCodes = canonicalCodes(clLen);
  let hclen = 15;
  while (hclen > 0 && clLen[CL_ORDER[hclen + 3]] === 0) hclen--;
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(2, 2); // BTYPE = 10 dynamic
  bw.write(hlit, 5);
  bw.write(hdist, 5);
  bw.write(hclen, 4);
  for (let k = 0; k <= hclen + 3; k++) bw.write(clLen[CL_ORDER[k]], 3);
  for (const [s, eb, ev] of toks) { bw.writeCode(clCodes[s], clLen[s]); if (eb) bw.write(ev, eb); }
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  writeOps(bw, ops, litCodes, litLen, distCodes, distLen);
  return true;
}

function encodeFixed(bw, isFinal, ops) {
  bw.write(isFinal ? 1 : 0, 1);
  bw.write(1, 2); // BTYPE = 01 fixed
  writeOps(bw, ops, FIXED_LIT_CODES, FIXED_LITLEN, FIXED_DIST_CODES, FIXED_DIST);
}

// Encode one block into the shared bit writer `bw` (the deflate stream is
// one continuous bitstream; blocks never restart at a byte boundary).
// Iterates the optimal parse: each pass re-estimates the Huffman costs
// from the previous pass's ops (zopfli iterates this; more passes help
// most when fixed Huffman is a poor model of the data, e.g. unfiltered
// RGB). Every pass's ops are encoded both fixed and dynamic; the smallest
// encoding seen wins.
function encodeOneBlock(bw, data, start, end, isFinal) {
  const mark0 = bw.mark();
  let bestBits = Infinity;
  let bestMark = mark0;
  // Try one candidate encoding; keep it only when it is the smallest so far.
  const consider = (fn) => {
    bw.restore(mark0);
    const ok = fn();
    if (ok !== false && bw.bitLength() < bestBits) {
      bestBits = bw.bitLength();
      bestMark = bw.mark();
    }
    bw.restore(bestMark);
  };
  let litLen = FIXED_LITLEN, distLen = FIXED_DIST;
  for (let it = 0; it < OPTS.iterations; it++) {
    const p = parseBlock(data, start, end, litLen, distLen);
    consider(() => { encodeFixed(bw, isFinal, p); return true; });
    const { litFreq, distFreq } = opsFrequencies(p);
    const ll = huffmanLengths(litFreq, 15);
    const dl = huffmanLengths(distFreq, 15);
    if (ll !== null && dl !== null) {
      consider(() => writeDynamicBlock(bw, isFinal, p, ll, dl));
    }
    // Re-estimate costs from these ops for the next pass (same lengths
    // just built — no need to rebuild them).
    if (ll === null || dl === null) break;
    litLen = ll; distLen = dl;
  }
  bw.restore(bestMark); // leave the writer at the best encoding found
}

/** Optimal-parse DEFLATE of `data` as one zlib stream, or null on bad input. */
export function deflateOptimal(data) {
  if (!(data instanceof Uint8Array) || data.length === 0) return null;
  const bw = new BitWriter();
  for (let s = 0; s < data.length; s += OPTS.blockSize) {
    const e = Math.min(data.length, s + OPTS.blockSize);
    encodeOneBlock(bw, data, s, e, e === data.length);
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

export function deflateZlib9(data) {
  return deflateSync(data, { level: 9, memLevel: 9 });
}
