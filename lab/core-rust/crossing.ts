/** Whether a program reaches the Rust module, in one engine. Usage: bun crossing.ts ENGINE */
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Result } from "../combined/driver.ts"
import { Core } from "./core.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
const COUNT = 1000
const RUNS = 6
const lab = await openLab(engine)
let bad = 0
function expect(what: string, right: boolean, found: unknown): void {
  if (!right) bad++
  console.log(engine, lab.version, right ? "right" : "WRONG", what, JSON.stringify(found))
}
const one = { host: { spread: "none" } }
// The second run on is in a kept instance, that another process used before.
const script = `i=0; while [ $i -lt ${RUNS} ]; do core mask ${COUNT}; i=$((i+1)); done`
for (const core of [undefined, Core.CHECKED, Core.RUST]) {
  await lab.reload()
  await lab.call("boot", { ...one, core })
  const { out, err, status } = await lab.call<Result>("sh", script)
  expect(`${core ?? "typescript"}: a mask that one process set is not seen by the next`, out === "0 wrong\n".repeat(RUNS) && status === 0, { out, err, status })
  const taken = await lab.call<number>("taken")
  const { reused } = await lab.call<{ reused: number }>("leftovers")
  expect("runs in a kept instance", reused >= RUNS - 1, reused)
  if (core === Core.CHECKED) expect("calls answered without JavaScript", taken >= RUNS * COUNT * 2, taken)
  // First numbers, on a busy machine. Not a measurement.
  console.log(engine, core ?? "typescript", (await lab.call<Result>("sh", "core cost 1000000")).out.trim())
}
await lab.close()
process.exit(bad)
