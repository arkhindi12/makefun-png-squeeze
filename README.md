# png-squeeze-01 — lossless PNG recompressor

Entry for make.fun bounty `png-squeeze-01-run-20261127`
("Squeeze screenshots into the smallest PNG", $100, deadline
2026-11-29 12:00 WIB). One program answers all 8 instances of a set:
each 1280×720 RGBA screenshot is rewritten losslessly as the smallest
PNG possible.

## How it works

1. **Decode** the stored input PNG (`lib/png.mjs` — own decoder, all
   five filters, all colour types; own PNG writer emitting only
   IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, one zlib stream).
2. **Screen** every lossless form (`lib/screen.mjs`): palette by count
   and by luminance (≤256 colours), grey / grey+alpha, RGB / RGBA,
   tRNS key for a single transparent value; each form with fixed,
   minsum and pairs per-row filters. Candidates are weighed with
   zlib level 6; the smallest wins. (Per-row brute-force filtering
   is intentionally off: +0.5% score for ~40 MB retained native
   memory per image — see `FILTERS` note in `lib/screen.mjs`.)
3. **Re-encode** the winner's filtered data with an optimal-parse
   DEFLATE (`lib/deflate.mjs`, zopfli-style, pure JS): hash-chain
   LZ77 with a per-length smallest-distance table, shortest-path DP
   over literal/match costs, two cost-model passes (fixed then
   dynamic Huffman), 128 KiB blocks. The final stream is the best
   of optimal-parse, zlib level 9 and zlib level 6 per image.

Pure Node.js builtins, no dependencies, no network, no clock, no
randomness: two executions write byte-identical outputs.

## Run (local, practice set)

```sh
MAKEFUN_INPUT_DIR=../kit/practice/input MAKEFUN_OUTPUT_DIR=../out node main.ts
node ../bench/score.mjs ../out   # practice score with the kit's checker
```

## Practice-set results (28 Nov 2026)

| instance | theme | bytes | scale | points |
|---|---|---|---|---|
| i001 | flat  | 12,340 | 13,547 | 726.05 |
| i002 | rich  | 52,273 | 55,063 | 700.44 |
| i003 | alpha | 100,630 | 107,892 | 711.54 |
| i004 | grey  | 103,824 | 110,521 | 707.06 |
| i005 | flat  | 16,552 | 18,669 | 742.25 |
| i006 | rich  | 171,789 | 185,295 | 715.26 |
| i007 | alpha | 60,890 | 64,285 | 701.87 |
| i008 | grey  | 24,757 | 26,807 | 717.64 |

**Score 715,264** (mean 715.26). House baseline fixed-paeth 1.0.0
scores **420,399** on the same set — beaten by **+70%**.
All 8 answers exact (0 differing pixels, kit checker).

## Grading budget (measured on this VM)

- Wall: ~34 s for the set of 8 (limit 60 s)
- Peak RSS: ~350 MB (limit 512 MB)
- Determinism: two runs byte-identical (sha256 verified)
- Repo size: ~35 KB (limit 1 MiB)

## Status

Implemented and benchmarked (Task 206, Directive 30). NOT submitted —
submit only if the benchmark beats the baseline (it does, by a wide
margin); submission is the next batch's job (Submission agent).
