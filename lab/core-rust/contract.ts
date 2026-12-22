/** More random runs than the contract test has, with Rust. Usage: bun contract.ts [FIRST_SEED] [SEEDS] [STEPS] */
import { general } from "../combined/core/five.ts"
import { randomRun } from "../combined/core/random.ts"
import { stopClock } from "../combined/core/world.ts"
import { rustChecked } from "./version.ts"

const [first = 100, seeds = 4, steps = 20_000] = process.argv.slice(2).map(Number)
stopClock()
await rustChecked.load!()
let wrong = 0
for (let seed = first; seed < first + seeds; seed++) {
  const before = rustChecked.taken()
  const run = randomRun(general, rustChecked, seed, steps)
  wrong += Number(run.bad.length > 0)
  const five = Object.entries(run.kinds).reduce((sum, [kind, count]) => sum + (/^(open|stat|close|dup|mask) /.test(kind) ? count : 0), 0)
  console.log(seed, run.steps, "steps,", five, "of the five calls,", rustChecked.taken() - before, "answered in Rust,", run.bad.length > 0 ? run.bad.join("\n  ") : "right")
}
process.exit(wrong)
