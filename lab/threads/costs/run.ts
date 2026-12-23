/**
 * What a system call costs a program that shares a Worker, one behind a lane, and one on main. All take turns.
 * Usage: run.ts ENGINE OUT.jsonl [ROUNDS] [CALL,...]. MAIN_CHECKOUT and MAIN_PROGRAMS name main's checkout and the
 * directory with its `costs.wasm` and `costs.json`; without them main is left out.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { openLab } from "../../combined/browsers.ts"
import type { Engine } from "../../home/browsers.ts"
import { Session } from "../../home/scoreboard/board/lib/session.ts"
import { serveMain } from "./main-server.ts"

const [engine = "chromium", out = "/dev/null", rounds = "3", only] = process.argv.slice(2) as [Engine, string?, string?, string?]
const BIG = 1 << 20
const FILE = "/work/big"
/** How many calls make one batch, and how many batches one run. A run stays under about a second on the slowest side. */
const CALLS: Readonly<Record<string, readonly [number, number]>> = {
  pid: [2000, 20], stat: [500, 20], open: [300, 20], read4k: [500, 20], read64k: [200, 15], read1m: [10, 15], pipe: [300, 20], round: [200, 15], child: [5, 15],
}
/** So many times more batches, to see what is left when a program has run for a while. */
const LONGER = Number(process.env.LONGER ?? 1)
/** `costs` runs twice in each round, once as the control of the other. */
const LANE_SPINS = (process.env.LANE_SPINS ?? "2000,0").split(",").map(Number)
interface Printed { out: string; err: string; status: number }
type Run = (args: string[]) => Promise<number[]>
interface Side { readonly name: string; readonly run: Run; close(): Promise<void> }

async function prototype(names: Readonly<Record<string, string>>, spins: number): Promise<Side[]> {
  const lab = await openLab(engine, { guests: ["costs", "costs-lane"] })
  await lab.call("boot", { guests: ["costs", "costs-lane"], workers: 3, warm: 3, runners: 4, laneSpins: spins, host: { lanes: ["costs-lane"] } })
  await lab.call("put", FILE, Array.from({ length: BIG }, () => 1))
  let closed: Promise<void> | undefined
  return Object.entries(names).map(([name, program]) => ({
    name,
    async run(args) {
      const { out, err, status } = await lab.call<Printed>("sh", `${program} ${args.join(" ")}`)
      if (status !== 0) throw new Error(`${name} ${args}: ${status} ${err}`)
      return out.trim().split("\n").map(Number)
    },
    close: () => (closed ??= lab.close()),
  }))
}
async function main(): Promise<Side[]> {
  const { MAIN_CHECKOUT, MAIN_PROGRAMS } = process.env
  if (!MAIN_CHECKOUT || !MAIN_PROGRAMS) return []
  const server = await serveMain(MAIN_CHECKOUT, MAIN_PROGRAMS)
  const session = await Session.open(engine)
  await session.goto(server.url)
  await session.page.waitForFunction("globalThis.costs && globalThis.crossOriginIsolated")
  const run: Run = (args) => session.page.evaluate(([big, wanted]) => (globalThis as unknown as { costs(big: number, args: string[]): Promise<number[]> }).costs(big, wanted), [BIG, args] as [number, string[]])
  return [{ name: "main", run, async close() {
    await session.close()
    server.stop()
  } }]
}

const LIMIT_MS = 20_000
/** A side that hangs loses this call and is not asked again. */
const stuck = new Set<string>()
async function limited(name: string, run: Run, args: string[]): Promise<number[]> {
  if (stuck.has(name)) return []
  const late = Bun.sleep(LIMIT_MS)
  const list = await Promise.race([run(args), late])
  if (list) return list
  stuck.add(name)
  throw new Error(`hangs in ${args}`)
}

const wanted = only ? only.split(",") : Object.keys(CALLS)
const times = new Map<string, number[]>()
let failed = 0
for (let round = 0; round < Number(rounds); round++) {
  const sides = await prototype({ shared: "costs", again: "costs", [`lane-${LANE_SPINS[0]}`]: "costs-lane" }, LANE_SPINS[0]!)
  for (const spins of LANE_SPINS.slice(1)) sides.push(...(await prototype({ [`lane-${spins}`]: "costs-lane" }, spins)))
  sides.push(...(await main()))
  const order = round % 2 === 0 ? sides : sides.toReversed()
  for (const call of wanted) {
    const [count, batches] = CALLS[call]!
    for (const { name, run } of order) {
      const load = loadavg()[0]
      // The first run is not counted: it compiles.
      const list = await limited(name, run, [call, String(count), "2", FILE]).then(() => limited(name, run, [call, String(count), String(batches * LONGER), FILE])).catch((error: unknown) => {
        failed++
        console.log(engine, name, call, String(error).slice(0, 1500))
        return []
      })
      times.set(`${call} ${name}`, (times.get(`${call} ${name}`) ?? []).concat(list))
      appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), engine, round, call, side: name, count, load, ms: list })}\n`)
    }
  }
  for (const side of sides) await Promise.race([side.close(), Bun.sleep(5000)])
  stuck.clear()
}
const at = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))] ?? NaN
const names = Array.from(new Set(Array.from(times.keys(), (key) => key.split(" ")[1]!)))
console.log(`${engine}, µs per call, median / p95 (batches)\n${["call"].concat(names).join(" | ")}`)
for (const call of wanted) {
  const cells = names.map((name) => {
    const list = times.get(`${call} ${name}`) ?? []
    return `${(at(list, 0.5) * 1000).toFixed(2)} / ${(at(list, 0.95) * 1000).toFixed(2)} (${list.length})`
  })
  console.log([call].concat(cells).join(" | "))
}
process.exit(failed ? 1 : 0)
