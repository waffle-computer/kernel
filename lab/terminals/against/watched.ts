/**
 * What watching files costs: versions of the prototype take turns in one engine. Usage: watched.ts ENGINE SECONDS NAME=DIST[=WATCHER]...
 * DIST is what `dist.ts` built. WATCHER is `page`, which hears of all changes below /tmp, or `program`, which watches each directory there.
 */
import { loadavg } from "node:os"
import { openLab, type Engine, type Lab } from "../../combined/browsers.ts"
import { GUEST_NAMES } from "../../combined/guest-names.ts"
import { ADDED_GUESTS } from "../../combined/places.ts"

interface Result {
  readonly out: string
  readonly ms: number
}
interface Side {
  readonly name: string
  readonly lab: Lab
  readonly samples: Map<string, number[]>
}
const FILES = 200
const TURNS = 60
const COPIES = 3
const COSTS = 2000
const WARMING = 3
const HANG_MS = 30_000
const loop = (body: string): string => `i=0; while [ $i -lt ${TURNS} ]; do ${body}; i=$((i+1)); done`

async function sh({ name, lab }: Side, script: string): Promise<Result> {
  const result = await Promise.race([lab.call<Result>("sh", script), Bun.sleep(HANG_MS)])
  if (!result) throw new Error(`${name} hangs in ${script}`)
  return result
}
async function measure(side: Side): Promise<Record<string, number[]>> {
  const found: Record<string, number[]> = { "clear": [], "cp -r of 200 files": [] }
  const empty = await sh(side, loop(":"))
  const full = await sh(side, loop("clear >/dev/null"))
  found.clear!.push((full.ms - empty.ms) / TURNS)
  for (let i = 0; i < COPIES; i++) {
    found["cp -r of 200 files"]!.push((await sh(side, "cp -r /tmp/many /tmp/copy")).ms)
    const { out } = await sh(side, "cat /tmp/copy/* | wc -c; rm -r /tmp/copy")
    if (out !== `${FILES * 6}\n`) throw new Error(`${side.name}: cp left ${JSON.stringify(out)}`)
  }
  const { out } = await sh(side, `watch costs ${COSTS}`)
  for (const [, what, us] of out.matchAll(/^(.*): ([\d.]+) us$/gm)) found[`${what} (us)`] = [Number(us)]
  return found
}
async function open(argument: string, engine: Engine): Promise<Side> {
  const [name, dist, watcher] = argument.split("=") as [string, string, string?]
  const side: Side = { name, lab: await openLab(engine, { dist }), samples: new Map() }
  await side.lab.call("boot", { workers: 4, warm: 4, guests: GUEST_NAMES.concat(ADDED_GUESTS) })
  await sh(side, `mkdir /tmp/many; i=0; while [ $i -lt ${FILES} ]; do echo hello >/tmp/many/$i; i=$((i+1)); done`)
  if (watcher === "page") await side.lab.call("watch", "/tmp")
  if (watcher === "program") await sh(side, "watch follow /tmp >/dev/null 2>&1 </dev/null &")
  for (let i = 0; i < WARMING; i++) await measure(side)
  return side
}
const at = (sorted: readonly number[], part: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]!

const [engine, seconds, ...named] = process.argv.slice(2) as [Engine, string, ...string[]]
const sides: Side[] = []
let bad = 0
try {
  for (const argument of named) sides.push(await open(argument, engine))
  const loads = [loadavg()[0]!]
  const end = performance.now() + Number(seconds) * 1000
  let rounds = 0
  for (; performance.now() < end; rounds++) {
    // Each goes first as often as the others.
    for (let i = 0; i < sides.length; i++) {
      const { samples, ...side } = sides[(i + rounds) % sides.length]!
      for (const [what, values] of Object.entries(await measure({ samples, ...side }))) samples.set(what, (samples.get(what) ?? []).concat(values))
    }
    loads.push(loadavg()[0]!)
  }
  for (const { name, lab, samples } of sides) {
    const heard = await lab.call("heard").catch(() => undefined)
    console.log(JSON.stringify({ engine, version: lab.version, side: name, rounds, load: loads.map((load) => Number(load.toFixed(1))), heard, samples: Object.fromEntries(samples) }))
  }
  console.log(`\n${engine} ${sides[0]!.lab.version}, median (95 of 100 below), load ${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}\n| | ${sides.map(({ name }) => name).join(" | ")} |\n|---|${"---:|".repeat(sides.length)}`)
  for (const what of sides[0]!.samples.keys()) {
    const cells = sides.map(({ samples }) => {
      const sorted = samples.get(what)!.toSorted((a, b) => a - b)
      return `${at(sorted, 0.5).toFixed(3)} (${at(sorted, 0.95).toFixed(3)})`
    })
    console.log(`| ${what} | ${cells.join(" | ")} |`)
  }
} catch (error) {
  bad = 1
  console.log("FAILED", String(error).slice(0, 2000))
}
await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
process.exit(bad)
