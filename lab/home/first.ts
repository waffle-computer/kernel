/** Check the shell scripts, then time single commands. Usage: bun first.ts ENGINE [OUT.json] */
import { type Engine, load, median, openLab, percentile } from "./browsers.ts"
import type { LoopTime } from "./shell.ts"

const [engine = "chromium", out] = process.argv.slice(2)
const lab = await openLab(engine as Engine)
const results: unknown[] = []
try {
  await lab.call("boot", {})
  const check = await lab.call<{ total: number; bad: unknown[]; diagnostics: string }>("check")
  console.log(engine, lab.version, `${check.total - check.bad.length} of ${check.total} scripts right`, check.bad.length ? JSON.stringify(check.bad) : "")
  for (const command of ["clear", "cat /dev/null", "echo hi | cat", "(:)"]) {
    for (const borrow of [true, false]) {
      await lab.reload()
      await lab.call("boot", { borrow })
      await lab.call("loop", command, 200, 1, false)
      const before = load()
      const { batches } = await lab.call<LoopTime>("loop", command, 200, 10, false)
      const { phases } = await lab.call<LoopTime>("loop", command, 200, 2, true)
      const counters = await lab.call("counters")
      const row = { engine, version: lab.version, command, borrow, medianMs: median(batches), p95Ms: percentile(batches, 0.95), batches, perBatch: 200, load: before, phases, counters }
      results.push(row)
      console.log(command, borrow ? "borrowed" : "second instance", `median ${row.medianMs.toFixed(3)} ms, p95 ${row.p95Ms.toFixed(3)} ms, load ${before}`, JSON.stringify(phases), JSON.stringify(counters))
    }
  }
} finally {
  if (out) await Bun.write(out, JSON.stringify({ date: new Date().toISOString(), results }, null, 1))
  await lab.close()
}
process.exit(0)
