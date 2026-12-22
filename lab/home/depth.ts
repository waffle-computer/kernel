/**
 * How many calls deep a C program can go before the engine ends it: right after a page load, when nothing is compiled, and
 * after 20 runs. On a JSPI stack, and on the Worker's own. Usage: bun depth.ts ENGINE OUT.json
 */
import { commit, type Engine, load, openLab } from "./browsers.ts"

const [engine, out] = process.argv.slice(2) as [Engine, string]
const DEPTHS = [250, 500, 750, 1000, 2000, 4000, 8000, 16_000, 32_000]
const PAGES = 4
const WARM_RUNS = 20
const FINE = "code 0 signal 0"
const lab = await openLab(engine)
const rows: unknown[] = []
const deep = async (calls: number): Promise<boolean> => (await lab.call<string>("direct", ["/usr/bin/guest", "deep", String(calls)])) === FINE
for (const ownStack of [false, true]) {
  for (const depth of DEPTHS) {
    let cold = 0
    let warm = 0
    for (let page = 0; page < PAGES; page++) {
      await lab.reload()
      await lab.call("boot", { pooled: true, meteredCalls: 256, ownStack })
      if (await deep(depth)) cold++
      for (let i = 0; i < WARM_RUNS; i++) await deep(Math.min(depth, 250))
      if (await deep(depth)) warm++
    }
    rows.push({ stack: ownStack ? "own" : "jspi", depth, pages: PAGES, cold, warm })
    console.log(engine, lab.version, ownStack ? "own stack" : "JSPI stack", depth, "calls: first run", `${cold}/${PAGES}`, "after 20 runs", `${warm}/${PAGES}`)
  }
}
await Bun.write(out, JSON.stringify({ date: new Date().toISOString(), engine, version: lab.version, part: "depth", commit: await commit(), load: load(), rows }, null, 1))
await lab.close()
process.exit(0)
