/**
 * What each call costs a real program, in a loop of its own Wasm. The builds take turns: A B, B A, and so on, each time in
 * a fresh page. Usage: bun cost.ts ENGINE TURNS CALLS NAME=DIRECTORY... where `freeze.ts` has built each directory.
 */
import { loadavg } from "node:os"
import { type Engine, type Lab, openLab } from "../browsers.ts"
import type { Result } from "../driver.ts"

const [engine, turns, calls, ...named] = process.argv.slice(2) as [Engine, string, string, ...string[]]
/** Rounds in one turn. The first ones warm up. */
const ROUNDS = 6
const WARM = 2
const sides: { readonly name: string; readonly lab: Lab }[] = []
for (const argument of named) {
  const [name, directory] = argument.split("=") as [string, string]
  sides.push({ name, lab: await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs` }) })
}
const times = new Map<string, number[]>()
const load = (): string => loadavg().map((n) => n.toFixed(1)).join(" ")
console.log(engine, sides[0]!.lab.version, new Date().toISOString(), "load", load())
for (let turn = 0; turn < Number(turns); turn++) {
  for (const { name, lab } of turn % 2 === 0 ? sides : sides.toReversed()) {
    await lab.reload()
    await lab.call("boot", { host: { spread: "none" } })
    const { out, status } = await lab.call<Result>("sh", `core cost ${calls} ${ROUNDS}`)
    if (status !== 0) throw new Error(`${name}: ${out}`)
    for (const line of out.trim().split("\n").slice(0, -1)) {
      const [call, ...taken] = line.split(" ")
      console.log("raw", engine, name, turn, line)
      const key = `${call} ${name}`
      times.set(key, (times.get(key) ?? []).concat(taken.slice(WARM).map(Number)))
    }
  }
}
for (const { lab } of sides) await lab.close()
const at = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.floor(list.length * share)]!
const table: Record<string, Record<string, string>> = {}
for (const [key, list] of times) {
  const [call, name] = key.split(" ") as [string, string]
  ;(table[call] ??= {})[name] = `${at(list, 0.5).toFixed(1)} (${at(list, 0.95).toFixed(1)})`
}
console.log("ns per call: median (p95), load after", load())
console.table(table)
