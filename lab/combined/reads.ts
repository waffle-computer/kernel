/** How often a Worker gives way beside a program, by what the program does. Usage: bun reads.ts ENGINE [whole] */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", whole] = process.argv.slice(2) as [Engine, string?]
const lab = await openLab(engine, { whole: whole === "whole" })
for (const spread of ["none", "busy"]) {
  await lab.reload()
  await lab.call("boot", { workers: 4, warm: 4, host: { spread } })
  await lab.call("sh", "echo hi")
  for (const guest of ["spin", "calls", "reads"]) {
    const before = await lab.call<Record<string, number>>("counters")
    const started = performance.now()
    const near = await lab.call<{ runsMs: number[]; timerLateMs: number }>("neighbour", guest, 40)
    const after = await lab.call<Record<string, number>>("counters")
    const ms = performance.now() - started
    const middle = near.runsMs.toSorted((a, b) => a - b)[20]!
    console.log(engine, lab.version, spread, guest, `${ms.toFixed(0)} ms, ${after.turns! - before.turns!} turns, one each ${(ms / (after.turns! - before.turns!)).toFixed(1)} ms, clear ${middle.toFixed(1)}, timer late ${near.timerLateMs.toFixed(1)}`)
  }
}
await lab.close()
process.exit(0)
