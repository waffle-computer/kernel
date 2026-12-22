/** What shells cost that wait at their prompts. Usage: idle.ts ENGINE dash|bash [COUNT...], where each COUNT is a total. */
import { type Engine, openLab } from "../combined/browsers.ts"
import { browserPss } from "../home/scoreboard/board/lib/memory.ts"

const SHELLS = { dash: ["/usr/bin/dash", "-i"], bash: ["/usr/bin/bash", "--norc", "--noprofile", "-i"] }
const MB = 1024 * 1024
const [engine, shell = "bash", ...totals] = process.argv.slice(2) as [Engine, keyof typeof SHELLS, ...string[]]
const lab = await openLab(engine, { entries: import.meta.dir })
/** The least of several looks, because collectors run now and then. */
async function settled(): Promise<number> {
  let least = Infinity
  for (let i = 0; i < 6; i++) {
    await Bun.sleep(1000)
    least = Math.min(least, browserPss().bytes)
  }
  return least / MB
}
try {
  await lab.call("boot", { workers: Number(process.env.WORKERS ?? 1) })
  const empty = await settled()
  console.log(`${engine} ${lab.version}, ${shell}: no shell ${empty.toFixed(0)} MiB`)
  let open = 0
  for (const total of (totals.length > 0 ? totals : ["1", "10", "30"]).map(Number)) {
    const started = performance.now()
    const counts = await lab.call<{ shells: number; memories: number; workers: number }>("shells", SHELLS[shell], total - open)
    const ms = (performance.now() - started) / (total - open)
    open = total
    const now = await settled()
    const wake = (await lab.call<number[]>("wake")).toSorted((a, b) => a - b)
    console.log(JSON.stringify({ engine, shell, ...counts, mib: Math.round(now), eachMib: +((now - empty) / total).toFixed(2), openMs: +ms.toFixed(1), wakeMedianMs: +wake[wake.length >> 1]!.toFixed(2), wakeWorstMs: +wake.at(-1)!.toFixed(2) }))
  }
} finally {
  await lab.close()
}
process.exit(0)
