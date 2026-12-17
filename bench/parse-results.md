# parseResults benchmark

Benchmarks the `parseResults` fast path on this branch against the unmodified published `@electric-sql/pglite@0.6.3` build.

## What changed

- `packages/pglite/src/parse.ts`:
  - Reuse `defaultParsers` directly when no query-level `options.parsers` are passed; when they are passed, merge once per `parseResults` call (while retaining the per-type query parser lookup needed for Proxy parser objects).
  - Hoist `currentResultSet.fields`, `msg.fields` and `fieldCount` out of the per-row path.
  - Build object rows with a direct loop instead of `Object.fromEntries(msg.fields.map(...))` and array rows with a preallocated `new Array(fieldCount)` loop instead of `msg.fields.map(...)`.

## Environment and method

- Host: Node **v26.2.0**, **darwin/arm64**, Apple M3, 8 CPUs
- Engines:
  - Baseline: published `@electric-sql/pglite@0.6.3` (`npm pack @electric-sql/pglite@0.6.3`, `package/dist/index.js`)
  - Fixed: local build of `packages/pglite/dist/index.js` from this branch
- Query benchmark: in-memory PGlite, 100,000 seeded rows, 100,000 deterministic ops (80% PK point read / 15% single-row update / 5% insert), 5 rounds alternating engine order in separate Node child processes; medians ± 1.96·stdev/√n; 0 errors and checksum verified every round
- Parse-only microbenchmark: synthetic `rowDescription` + `dataRow` + `commandComplete` message arrays passed directly to `parseResults`, 5 alternating runs per shape, same process; medians reported

## End-to-end query benchmark

| Engine | ops/sec (95% CI) | mixed total ms | p50 ms | p99 ms | Errors / checksum |
|---|---:|---:|---:|---:|---|
| Baseline (upstream 0.6.3) | 22,467.4 ± 435.7 | 4,450.9 | 0.0419 | 0.0667 | 0 / ok |
| Fixed (this branch) | 22,494.0 ± 1,138.8 | 4,445.6 | 0.0413 | 0.0663 | 0 / ok |

**End-to-end difference: 1.0012x (+0.12%), within CIs.** Current `main` already includes #1226 (`parsers-per-column`), which removed the unconditional `{ ...defaultParsers, ...options?.parsers }` spread that dominated the original 0.5.8 proof; on this 100k point-query workload, result parsing is now only a small fraction (~0.5%) of total query time.

For context: the conditional parser-spread part of this patch, applied alone to `@electric-sql/pglite@0.5.8` before #1226, previously measured 9,958.8 → 22,787.1 ops/sec (+128.8%, 2.29x) on this same workload.

## Parse-only microbenchmark (`parseResults` with synthetic messages)

| Shape | Baseline µs/call | Fixed µs/call | Baseline calls/s | Fixed calls/s | Speedup |
|---|---:|---:|---:|---:|---:|
| 2 cols × 1 row | 0.2780 | 0.2000 | 3,596,740 | 5,000,401 | **1.39x (+39.0%)** |
| 20 cols × 1 row | 1.4051 | 0.7733 | 711,699 | 1,293,103 | **1.82x (+81.7%)** |
| 2 cols × 100 rows | 14.0394 | 6.4946 | 71,228 | 153,974 | **2.16x (+116.2%)** |

The row-construction change is measurable when parsing is significant (wide rows or multi-row result sets), even though it is hidden by server execution in the single-row point-query query benchmark.

## Reproduce

```bash
# Build the branch
pnpm install --filter '@electric-sql/pglite...' --frozen-lockfile --ignore-scripts
pnpm --filter @electric-sql/pg-protocol build
pnpm --filter @electric-sql/pglite-utils build
pnpm --filter @electric-sql/pglite build

# Get the baseline module
npm pack @electric-sql/pglite@0.6.3 --pack-destination /tmp
mkdir -p /tmp/pglite-upstream
tar -xzf /tmp/electric-sql-pglite-0.6.3.tgz -C /tmp/pglite-upstream package/dist

node bench/parse-results.mjs \
  --baseline /tmp/pglite-upstream/package/dist/index.js \
  --fixed packages/pglite/dist/index.js \
  --rounds 5 --ops 100000 \
  --out bench/parse-results.json
```

Raw output: `bench/parse-results.log`, `bench/parse-results.json`.

## Tests

`pnpm --dir packages/pglite test:basic` passed: **66 files, 368 passed / 2 skipped**; typecheck and Prettier passed.
