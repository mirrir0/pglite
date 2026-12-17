#!/usr/bin/env node
/**
 * Benchmark the parseResults fast path against an unmodified PGlite build.
 *
 * Both engines execute the same deterministic 100k-row mixed workload
 * (80% point reads / 15% single-row updates / 5% inserts) in separate Node
 * child processes so JIT/WASM/GC state cannot leak between measurements.
 *
 * Usage:
 *   node bench/parse-results.mjs \
 *     --baseline /tmp/pglite-upstream/package/dist/index.js \
 *     --fixed packages/pglite/dist/index.js \
 *     --out bench/parse-results.json
 *
 * Options: --rows 100000 --ops 100000 --rounds 5 --seed 0x12345678
 *          --read-pct 80 --update-pct 15 --insert-pct 5
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const root = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const args = {
    rows: 100000,
    ops: 100000,
    readPct: 80,
    updatePct: 15,
    insertPct: 5,
    seed: 0x12345678,
    rounds: 5,
    baseline: null,
    fixed: path.join(root, 'packages/pglite/dist/index.js'),
    out: null,
    engine: null,
    module: null,
    worker: false,
    help: false,
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    switch (a) {
      case '--rows':
        args.rows = Number(next())
        break
      case '--ops':
        args.ops = Number(next())
        break
      case '--read-pct':
        args.readPct = Number(next())
        break
      case '--update-pct':
        args.updatePct = Number(next())
        break
      case '--insert-pct':
        args.insertPct = Number(next())
        break
      case '--seed':
        args.seed = Number(next()) >>> 0
        break
      case '--rounds':
        args.rounds = Math.max(1, Number(next()))
        break
      case '--baseline':
        args.baseline = path.resolve(next())
        break
      case '--fixed':
        args.fixed = path.resolve(next())
        break
      case '--out':
        args.out = path.resolve(next())
        break
      case '--engine':
        args.engine = next()
        break
      case '--module':
        args.module = path.resolve(next())
        break
      case '--worker':
        args.worker = true
        break
      case '--help':
      case '-h':
        args.help = true
        break
      default:
        throw new Error(`unknown argument: ${a}`)
    }
  }
  if (args.readPct + args.updatePct + args.insertPct !== 100) {
    throw new Error('read-pct + update-pct + insert-pct must equal 100')
  }
  return args
}

function makeRng(seed) {
  let s = seed >>> 0 || 1
  return () => {
    s ^= s << 13
    s >>>= 0
    s ^= s >>> 17
    s ^= s << 5
    s >>>= 0
    return s >>> 0
  }
}

function round(n, d = 2) {
  return Number(n.toFixed(d))
}
function median(values) {
  const s = [...values].sort((a, b) => a - b)
  return s.length ? s[Math.floor(s.length / 2)] : 0
}
function summarize(values, digits = 2) {
  const med = median(values)
  const mean = values.reduce((a, b) => a + b, 0) / values.length
  const variance =
    values.length > 1
      ? values.reduce((a, v) => a + (v - mean) ** 2, 0) / (values.length - 1)
      : 0
  const ci95 =
    values.length > 1
      ? (1.96 * Math.sqrt(variance)) / Math.sqrt(values.length)
      : 0
  return {
    median: round(med, digits),
    ci95: round(ci95, digits),
    mean: round(mean, digits),
  }
}

async function runWorker(args) {
  const mod = await import(pathToFileURL(args.module).href)
  const PGlite = mod.PGlite
  if (!PGlite) throw new Error(`no PGlite export in ${args.module}`)

  const readSql = 'SELECT val, payload FROM bench WHERE id = $1'
  const updateSql = 'UPDATE bench SET val = val + 1 WHERE id = $1'
  const insertSql = 'INSERT INTO bench (id, val, payload) VALUES ($1, $2, $3)'
  const payload = 'x'.repeat(48)

  const tCreate0 = performance.now()
  const pg = await PGlite.create()
  const createMs = performance.now() - tCreate0
  const version = (await pg.query('select version() as v')).rows[0].v

  const tSeed0 = performance.now()
  await pg.exec(
    'CREATE TABLE bench (id int primary key, val int not null, payload text not null)',
  )
  await pg.exec(
    `INSERT INTO bench (id, val, payload) SELECT g, g % 1000, repeat('x', 48) FROM generate_series(1, ${Math.floor(args.rows)}) g`,
  )
  const seedMs = performance.now() - tSeed0

  const warm = makeRng(0x9e3779b9)
  for (let i = 0; i < 100; i++) {
    await pg.query(readSql, [1 + (warm() % args.rows)])
  }

  const rng = makeRng(args.seed)
  const totalOps = Math.floor(args.ops)
  const latencies = new Float64Array(totalOps)
  let reads = 0,
    updates = 0,
    inserts = 0,
    errors = 0
  let firstError = null
  let nextInsertId = Math.floor(args.rows) + 1

  const tMix0 = performance.now()
  for (let i = 0; i < totalOps; i++) {
    const roll = rng() % 100
    const id = 1 + (rng() % args.rows)
    const t0 = performance.now()
    try {
      if (roll < args.readPct) {
        await pg.query(readSql, [id])
        reads++
      } else if (roll < args.readPct + args.updatePct) {
        await pg.query(updateSql, [id])
        updates++
      } else {
        const newId = nextInsertId++
        await pg.query(insertSql, [newId, newId % 1000, payload])
        inserts++
      }
    } catch (e) {
      errors++
      if (!firstError) firstError = String(e?.message ?? e)
    }
    latencies[i] = performance.now() - t0
  }
  const mixedMs = performance.now() - tMix0
  const sorted = Array.from(latencies).sort((a, b) => a - b)
  const pct = (p) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0

  const check = await pg.query(
    'SELECT count(*)::int AS c, coalesce(sum(id),0)::bigint AS sid, coalesce(sum(val),0)::bigint AS sval FROM bench',
  )
  const cr = check.rows[0]
  const expectedRows = Math.floor(args.rows) + inserts
  const expectedIdSum =
    BigInt((Math.floor(args.rows) * (Math.floor(args.rows) + 1)) / 2) +
    (BigInt(inserts) *
      (2n * BigInt(Math.floor(args.rows)) + BigInt(inserts) + 1n)) /
      2n
  const seedValSum =
    BigInt(Math.floor(args.rows / 1000)) * 499500n +
    (BigInt(Math.floor(args.rows) % 1000) *
      BigInt((Math.floor(args.rows) % 1000) + 1)) /
      2n
  const insertedValSum = Array.from({ length: inserts }, (_, k) =>
    BigInt((Math.floor(args.rows) + 1 + k) % 1000),
  ).reduce((a, b) => a + b, 0n)
  const expectedValSum = seedValSum + BigInt(updates) + insertedValSum
  const checksumOk =
    Number(cr.c) === expectedRows &&
    BigInt(cr.sid) === expectedIdSum &&
    BigInt(cr.sval) === expectedValSum

  const rssMb = round(process.memoryUsage().rss / 1048576, 1)
  await pg.close()

  const result = {
    engine: args.engine,
    module: args.module,
    version,
    rows: Math.floor(args.rows),
    ops: totalOps,
    createMs: round(createMs, 1),
    seedMs: round(seedMs, 1),
    mixedMs: round(mixedMs, 2),
    opsPerSec: round((totalOps / mixedMs) * 1000, 2),
    avgMs: round(mixedMs / totalOps, 4),
    p50Ms: round(pct(0.5), 4),
    p95Ms: round(pct(0.95), 4),
    p99Ms: round(pct(0.99), 4),
    reads,
    updates,
    inserts,
    errors,
    firstError,
    checksumOk,
    rssMb,
  }
  console.log(JSON.stringify(result))
}

const args = parseArgs(process.argv)

if (args.help) {
  console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0])
  process.exit(0)
}
if (args.worker) {
  await runWorker(args)
  process.exit(0)
}
if (!args.baseline) {
  throw new Error('--baseline <path-to-upstream-dist/index.js> is required')
}
if (!fs.existsSync(args.baseline))
  throw new Error(`baseline module not found: ${args.baseline}`)
if (!fs.existsSync(args.fixed))
  throw new Error(`fixed module not found: ${args.fixed}`)

const report = {
  meta: {
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpus: os.availableParallelism?.() ?? os.cpus().length,
    rows: args.rows,
    ops: args.ops,
    rounds: args.rounds,
    seed: args.seed,
    mix: `${args.readPct}/${args.updatePct}/${args.insertPct}`,
    baseline: args.baseline,
    fixed: args.fixed,
  },
  rounds: [],
  summary: {},
}

function runChild(engine, modulePath, roundIndex) {
  const childArgs = [
    __filename,
    '--worker',
    '--engine',
    engine,
    '--module',
    modulePath,
    '--rows',
    String(args.rows),
    '--ops',
    String(args.ops),
    '--seed',
    String(args.seed),
    '--read-pct',
    String(args.readPct),
    '--update-pct',
    String(args.updatePct),
    '--insert-pct',
    String(args.insertPct),
  ]
  const proc = spawnSync(process.execPath, childArgs, {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  if (proc.status !== 0) {
    throw new Error(
      `${engine} round ${roundIndex + 1} failed (exit ${proc.status}):\n${proc.stderr}`,
    )
  }
  const lines = proc.stdout.trim().split('\n').filter(Boolean)
  const result = JSON.parse(lines[lines.length - 1])
  return result
}

async function runParseMicrobench(baselinePath, fixedPath) {
  const baseMod = await import(pathToFileURL(baselinePath).href)
  const fixedMod = await import(pathToFileURL(fixedPath).href)
  const shapes = [
    { name: 'small', cols: 2, rows: 1, iters: 200000 },
    { name: 'wide', cols: 20, rows: 1, iters: 30000 },
    { name: 'many-rows', cols: 2, rows: 100, iters: 3000 },
  ]
  const runs = 5
  const out = {}
  for (const shape of shapes) {
    const mkMsgs = () => {
      const rowDesc = {
        name: 'rowDescription',
        fields: Array.from({ length: shape.cols }, (_, i) => ({
          name: 'c' + i,
          dataTypeID: i === 0 ? 23 : 25,
        })),
      }
      const dataRow = {
        name: 'dataRow',
        fields: Array.from({ length: shape.cols }, (_, i) =>
          i === 0 ? '12345' : 'x'.repeat(48),
        ),
      }
      const msgs = [rowDesc]
      for (let r = 0; r < shape.rows; r++) msgs.push(dataRow)
      msgs.push({ name: 'commandComplete', text: `SELECT ${shape.rows}` })
      return msgs
    }
    const msgs = mkMsgs()
    const measure = (mod) => {
      const parse = mod.parse.parseResults
      const parsers = mod.types.parsers
      for (let i = 0; i < 100; i++) parse(msgs, parsers)
      const t0 = performance.now()
      for (let i = 0; i < shape.iters; i++) parse(msgs, parsers)
      const dt = performance.now() - t0
      return {
        callsPerSec: (shape.iters / dt) * 1000,
        usPerCall: (dt / shape.iters) * 1000,
        rowsPerSec: ((shape.rows * shape.iters) / dt) * 1000,
      }
    }
    const baseRuns = [],
      fixedRuns = []
    for (let r = 0; r < runs; r++) {
      if (r % 2 === 0) {
        baseRuns.push(measure(baseMod))
        fixedRuns.push(measure(fixedMod))
      } else {
        fixedRuns.push(measure(fixedMod))
        baseRuns.push(measure(baseMod))
      }
    }
    const summarizeRuns = (rs) => ({
      callsPerSec: summarize(rs.map((x) => x.callsPerSec)),
      usPerCall: summarize(
        rs.map((x) => x.usPerCall),
        4,
      ),
      rowsPerSec: summarize(rs.map((x) => x.rowsPerSec)),
    })
    const b = summarizeRuns(baseRuns)
    const f = summarizeRuns(fixedRuns)
    out[shape.name] = {
      cols: shape.cols,
      rows: shape.rows,
      runs,
      baseline: b,
      fixed: f,
      speedup: round(f.callsPerSec.median / b.callsPerSec.median, 3),
      speedupPct: round(
        (f.callsPerSec.median / b.callsPerSec.median - 1) * 100,
        2,
      ),
    }
  }
  return out
}

const byEngine = { baseline: [], fixed: [] }
for (let r = 0; r < args.rounds; r++) {
  const order =
    r % 2 === 0
      ? [
          ['baseline', args.baseline],
          ['fixed', args.fixed],
        ]
      : [
          ['fixed', args.fixed],
          ['baseline', args.baseline],
        ]
  for (const [engine, modulePath] of order) {
    const result = runChild(engine, modulePath, r)
    result.round = r + 1
    byEngine[engine].push(result)
    report.rounds.push(result)
    console.log(
      `round ${r + 1} ${engine.padEnd(8)} ${String(result.opsPerSec).padStart(9)} ops/s ` +
        `mixed=${result.mixedMs} ms p50=${result.p50Ms} p99=${result.p99Ms} ` +
        `errors=${result.errors} checksum=${result.checksumOk ? 'ok' : 'FAIL'}`,
    )
  }
}

for (const engine of ['baseline', 'fixed']) {
  const rs = byEngine[engine]
  report.summary[engine] = {
    rounds: rs.length,
    opsPerSec: summarize(rs.map((x) => x.opsPerSec)),
    mixedMs: summarize(rs.map((x) => x.mixedMs)),
    avgMs: summarize(
      rs.map((x) => x.avgMs),
      4,
    ),
    p50Ms: summarize(
      rs.map((x) => x.p50Ms),
      4,
    ),
    p95Ms: summarize(
      rs.map((x) => x.p95Ms),
      4,
    ),
    p99Ms: summarize(
      rs.map((x) => x.p99Ms),
      4,
    ),
    createMs: summarize(
      rs.map((x) => x.createMs),
      1,
    ),
    seedMs: summarize(
      rs.map((x) => x.seedMs),
      1,
    ),
    rssMb: summarize(
      rs.map((x) => x.rssMb),
      1,
    ),
    errors: rs.reduce((a, x) => a + x.errors, 0),
    checksumAllOk: rs.every((x) => x.checksumOk),
  }
}
const b = report.summary.baseline
const f = report.summary.fixed
report.summary.speedup = round(f.opsPerSec.median / b.opsPerSec.median, 4)
report.summary.speedupPct = round(
  (f.opsPerSec.median / b.opsPerSec.median - 1) * 100,
  2,
)
report.summary.mixedMsReductionPct = round(
  (1 - f.mixedMs.median / b.mixedMs.median) * 100,
  2,
)

console.log('\nSUMMARY')
for (const [label, s] of [
  ['baseline', b],
  ['fixed   ', f],
]) {
  console.log(
    `${label} ops/s=${s.opsPerSec.median} +/- ${s.opsPerSec.ci95} | ` +
      `mixed=${s.mixedMs.median} ms | p50=${s.p50Ms.median} | p99=${s.p99Ms.median} | ` +
      `errors=${s.errors} checksum=${s.checksumAllOk ? 'ok' : 'FAIL'}`,
  )
}
console.log(
  `SPEEDUP fixed/baseline = ${report.summary.speedup}x (+${report.summary.speedupPct}%), ` +
    `mixed total time change ${report.summary.mixedMsReductionPct}%`,
)

console.log(
  '\nPARSE-ONLY MICROBENCHMARK (synthetic messages, parseResults only)',
)
report.parseOnly = await runParseMicrobench(args.baseline, args.fixed)
for (const [shape, r] of Object.entries(report.parseOnly)) {
  console.log(
    `${shape.padEnd(10)} cols=${String(r.cols).padStart(2)} rows=${String(r.rows).padStart(3)} | ` +
      `baseline ${r.baseline.usPerCall.median} us/call (${r.baseline.callsPerSec.median} calls/s) | ` +
      `fixed ${r.fixed.usPerCall.median} us/call (${r.fixed.callsPerSec.median} calls/s) | ` +
      `fixed/baseline ${r.speedup}x (+${r.speedupPct}%)`,
  )
}

if (args.out) {
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2))
  console.log(`Wrote ${args.out}`)
}
