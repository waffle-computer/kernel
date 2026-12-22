/**
 * Timings in one engine. Usage: bun measure.ts ENGINE PART OUT.json
 * PART is commands, imports, storm, abuse or live. LAB_WHOLE=1 runs the whole Chromium instead of its headless shell.
 */
import { commit, type Engine, type Lab, load, median, openLab, percentile, WHOLE_CHROMIUM } from "./browsers.ts"
import type { ImportCost } from "./imports-cost.ts"
import type { LoopTime, Storm } from "./shell.ts"

const [engine, part, out] = process.argv.slice(2) as [Engine, string, string]
const BEST = { pooled: true, meteredCalls: 256 }
const WAYS: Readonly<Record<string, Record<string, unknown>>> = {
  "borrowed instance, lent memory": BEST,
  "borrowed instance, new memory": { ...BEST, pooled: false },
  "borrowed instance, lent memory dropped after 4 more pages": { ...BEST, sparePages: 4 },
  "vfork, lent memory": { ...BEST, shared: true },
  "second instance, lent memory": { ...BEST, borrow: false },
  "second instance, new memory": { ...BEST, borrow: false, pooled: false },
  "borrowed instance, lent memory, an entrance per program": { ...BEST, oneEntrance: false },
  "borrowed instance, lent memory, no gate": { ...BEST, gated: false },
  "borrowed instance, lent memory, calls not counted": { pooled: true },
}
const BATCH_MS = 200
const rows: unknown[] = []

function summary(times: readonly number[]): { medianMs: number; p95Ms: number; samples: number } {
  return { medianMs: median(times), p95Ms: percentile(times, 0.95), samples: times.length }
}
async function commands(lab: Lab): Promise<void> {
  for (const [way, options] of Object.entries(WAYS)) {
    await lab.reload()
    await lab.call("boot", options)
    for (const command of ["clear", "cat /dev/null"]) {
      const { batches: warm } = await lab.call<LoopTime>("loop", command, 100, 3, false)
      const count = Math.min(400, Math.max(50, Math.round(BATCH_MS / warm.at(-1)!)))
      const before = load()
      const { batches } = await lab.call<LoopTime>("loop", command, count, 15, false)
      const { phases } = await lab.call<LoopTime>("loop", command, count, 2, true)
      rows.push({ way, command, count, load: before, ...summary(batches), batches, phasesUs: phases })
      console.log(engine, way, "|", command, "|", JSON.stringify(summary(batches)), "load", before, JSON.stringify(phases))
    }
    if (options !== BEST) continue
    const before = load()
    const batches = await lab.call<number[]>("spawnLoop", "/usr/bin/clear", 200, 15)
    rows.push({ way: "posix_spawn, no fork", command: "clear", count: 200, load: before, ...summary(batches), batches })
    console.log(engine, "posix_spawn |", JSON.stringify(summary(batches)), "load", before)
  }
}
async function imports(lab: Lab): Promise<void> {
  const before = load()
  for (const cost of await lab.call<ImportCost[]>("importCosts")) {
    rows.push({ ...cost, load: before, medianNs: median(cost.batchesNs), p95Ns: percentile(cost.batchesNs, 0.95) })
    console.log(engine, cost.arity, cost.way, `${median(cost.batchesNs).toFixed(1)} ns`)
  }
}
async function storm(lab: Lab): Promise<void> {
  for (const pooled of [false, true]) {
    await lab.reload()
    await lab.call("boot", { ...BEST, pooled })
    const before = load()
    const result = await lab.call<Storm>("storm", "clear", 20_000, 25_000)
    rows.push({ pooled, load: before, ...result, diagnostics: await lab.call("diagnostics") })
    console.log(engine, pooled ? "lent" : "new", JSON.stringify(result))
  }
}
async function abuse(lab: Lab): Promise<void> {
  for (const meteredCalls of [0, 256]) {
    await lab.reload()
    await lab.call("boot", { ...BEST, meteredCalls })
    const before = load()
    const result = await lab.call<Record<string, unknown>>("abuse")
    rows.push({ meteredCalls, load: before, ...result, diagnostics: await lab.call("diagnostics") })
    console.log(engine, meteredCalls, JSON.stringify(result, (key, value) => (key === "runsMs" ? undefined : value)))
  }
  for (const mib of [64, 512, 1024]) {
    const row = await lab.call("grow", mib)
    rows.push(row)
    console.log(engine, JSON.stringify(row))
  }
}
/** How many programs can be alive in one page. */
async function live(lab: Lab): Promise<void> {
  await lab.reload()
  await lab.call("boot", BEST)
  const before = load()
  const row = await lab.call<Record<string, unknown>>("crowd", 1000)
  rows.push({ load: before, ...row, diagnostics: String(await lab.call("diagnostics")).slice(0, 2000) })
  console.log(engine, JSON.stringify(row))
}
const PARTS: Readonly<Record<string, (lab: Lab) => Promise<void>>> = { commands, imports, storm, abuse, live }

const lab = await openLab(engine, process.env.LAB_WHOLE ? WHOLE_CHROMIUM : {})
const LIMIT_MS = 150_000
const limit = setTimeout(async () => {
  console.log(engine, part, "HANG", await Promise.race([lab.call("describe"), Bun.sleep(1000)]))
  await finish(1)
}, LIMIT_MS)
async function finish(code: number): Promise<never> {
  clearTimeout(limit)
  await Bun.write(out, JSON.stringify({ date: new Date().toISOString(), engine, version: lab.version, part, commit: await commit(), rows }, null, 1))
  await lab.close()
  process.exit(code)
}
try {
  await PARTS[part]!(lab)
  await finish(0)
} catch (error) {
  rows.push({ failed: String(error) })
  console.log(engine, part, "FAILED", String(error).slice(0, 2000))
  await finish(1)
}
