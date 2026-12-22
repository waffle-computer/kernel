/** Run each misbehaving program in a browser of its own, to see which one takes the page down. Usage: bun crash.ts ENGINE */
import { FAULTS } from "./abuse.ts"
import { type Engine, openLab } from "./browsers.ts"

const engine = (process.argv[2] ?? "chromium") as Engine
const LIMIT_MS = 12_000
type Step = readonly [name: string, op: string, arg: unknown]
const steps = FAULTS.map(([script]): Step => [script, "sh", script]).concat(
  [["Ctrl-C spin", "interrupt", ["/usr/bin/guest", "spin"]], ["Ctrl-C calls", "interrupt", ["/usr/bin/guest", "calls"]]],
  ["none", "spin", "calls", "stats", "reads"].map((guest): Step => [`beside ${guest}`, "neighbour", guest]),
)
for (const meteredCalls of [256, 0]) {
  for (const [name, op, arg] of steps) {
    const lab = await openLab(engine)
    try {
      await lab.call("boot", { pooled: true, meteredCalls })
      const result = await Promise.race([lab.call(op, arg), Bun.sleep(LIMIT_MS).then(() => "HANG")])
      console.log(engine, meteredCalls, name, "|", JSON.stringify(result, (key, value) => (key === "runsMs" ? undefined : value)))
    } catch (error) {
      console.log(engine, meteredCalls, name, "| FAILED", String(error).slice(0, 200))
    } finally {
      await lab.close()
    }
  }
}
process.exit(0)
