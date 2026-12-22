/** Usage: bun reset-cost-run.ts ENGINE [PROGRAM...] */
import { type Engine, openLab } from "./browsers.ts"
import type { ResetCost } from "./reset-cost.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const names = wanted.length > 0 ? wanted : ["clear", "cat", "ls", "dash", "bash"]
const quantile = (list: readonly number[], share: number): string => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!.toFixed(1)
const lab = await openLab(engine)
await lab.call("boot", { host: { spread: "none" } })
for (const name of names) {
  const cost = await lab.call<ResetCost>("resetCost", name, 10)
  const parts = (["fresh", "globals", "stack", "data", "heap"] as const).map((part) => `${part} ${quantile(cost[part], 0.5)} (p95 ${quantile(cost[part], 0.95)})`)
  console.log(engine, lab.version, name.padEnd(6), `${cost.pages} pages, stack ${cost.stackKiB.toFixed(0)} KiB, data ${cost.dataKiB.toFixed(0)} KiB; µs:`, parts.join(", "))
}
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(0)
