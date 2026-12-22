/**
 * Whether it helps to run the kernel and the shell for a while when the page loads, and for how long that lasts. An engine
 * may drop compiled code that nobody uses, so the prompts are timed at once, after some minutes, and again after garbage
 * collections. Usage: bun warm.ts OUT.jsonl MINUTES ENGINE...
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, type Lab, openLab } from "./browsers.ts"

const [out, minutes, ...engines] = process.argv.slice(2) as [string, string, ...Engine[]]
/** Prompts without a rest, right after the start. */
const WARMING = [0, 50, 300]
const REST_MS = 150
const PROMPTS = 6
const TURNS = 7
interface Side { readonly engine: Engine; readonly lab: Lab; readonly rounds: number; readonly warmMs: number; readonly busyMs: number; readonly phases: Record<string, number[]> }
const quantile = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!

async function open(engine: Engine, rounds: number): Promise<Side> {
  const lab = await openLab(engine)
  await lab.call("boot", { host: { spread: "none" } })
  await lab.call("preload", ["dash", "clear"])
  const started = performance.now()
  // Between two prompts there is a timer, which browsers hold back for 4 ms.
  const times = rounds > 0 ? await lab.call<number[]>("prompts", "clear", rounds, -1) : []
  return { engine, lab, rounds, warmMs: performance.now() - started, busyMs: times.reduce((sum, ms) => sum + ms, 0), phases: {} }
}
async function phase(name: string, sides: readonly Side[]): Promise<void> {
  for (const engine of engines) {
    const mine = sides.filter((side) => side.engine === engine)
    for (let turn = 0; turn < TURNS; turn++) {
      for (const { lab, phases } of turn % 2 ? mine : mine.toReversed()) (phases[name] ??= []).push(...(await lab.call<number[]>("prompts", "clear", PROMPTS, REST_MS)).slice(1))
    }
  }
}
const sides: Side[] = []
try {
  for (const engine of engines) for (const rounds of WARMING) sides.push(await open(engine, rounds))
  await phase("at once", sides)
  await Bun.sleep(Number(minutes) * 60_000)
  await phase(`after ${minutes} minutes`, sides)
  await Promise.all(sides.map(({ lab }) => lab.call("churn", 400)))
  await phase("after garbage collections", sides)
  for (const { engine, lab, rounds, warmMs, busyMs, phases } of sides) {
    appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), engine, version: lab.version, commit: process.env.LAB_COMMIT, rounds, warmMs, busyMs, load: loadavg()[0], phases })}\n`)
    console.log(engine, `${rounds} rounds in ${warmMs.toFixed(0)} ms, ${busyMs.toFixed(0)} of them busy:`, Object.entries(phases).map(([name, ms]) => `${name} ${quantile(ms, 0.5).toFixed(3)} (p95 ${quantile(ms, 0.95).toFixed(3)}, n ${ms.length})`).join(" | "))
  }
} catch (error) {
  console.log("FAILED", String(error).slice(0, 2000))
}
await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(8000)])
process.exit(0)
