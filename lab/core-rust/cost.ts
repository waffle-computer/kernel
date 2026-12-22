/**
 * What each call costs a real program, in a loop of its own Wasm. The versions take turns: A B, B A, and so on, each time in
 * a fresh page. For first numbers. `MEASURE.md` has the comparison that counts.
 * Usage: bun cost.ts ENGINE [VERSION,...] [TURNS] [CALLS]. A version is a name from `core/version.ts`.
 */
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Result } from "../combined/driver.ts"
import { Core } from "./core.ts"

const [engine = "chromium", names = "general,rust", turns = "4", calls = "100000"] = process.argv.slice(2) as [Engine, ...string[]]
const versions = names.split(",")
/** Rounds in one turn. The first ones warm up. */
const ROUNDS = 6
const WARM = 2
const isRust = (name: string): boolean => (Object.values(Core) as string[]).includes(name)
const lab = await openLab(engine)
const times = new Map<string, number[]>()
console.log(engine, lab.version, new Date().toISOString(), "load", loadavg().map((n) => n.toFixed(1)).join(" "))
for (let turn = 0; turn < Number(turns); turn++) {
  for (const version of turn % 2 === 0 ? versions : versions.toReversed()) {
    await lab.reload()
    await lab.call("boot", isRust(version) ? { core: version, host: { spread: "none" } } : { host: { spread: "none", five: version } })
    const { out, status } = await lab.call<Result>("sh", `core cost ${calls} ${ROUNDS}`)
    if (status !== 0) throw new Error(`${version}: ${out}`)
    for (const line of out.trim().split("\n").slice(0, -1)) {
      const [call, ...taken] = line.split(" ")
      console.log("raw", engine, version, turn, line)
      const key = `${call} ${version}`
      times.set(key, (times.get(key) ?? []).concat(taken.slice(WARM).map(Number)))
    }
  }
}
await lab.close()
const at = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.floor(list.length * share)]!
const table: Record<string, Record<string, string>> = {}
for (const key of times.keys()) {
  const [call, version] = key.split(" ") as [string, string]
  const list = times.get(key)!
  ;(table[call] ??= {})[version] = `${at(list, 0.5).toFixed(1)} (${at(list, 0.95).toFixed(1)})`
}
console.log("ns per call: median (p95), load after", loadavg().map((n) => n.toFixed(1)).join(" "))
console.table(table)
