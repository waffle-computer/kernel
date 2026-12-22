/**
 * Whether the module that ships and the one with pauses do the same: long random runs through both, with equal results,
 * equal memory of the program and equal tables all the way. Usage: bun same.ts [FIRST_SEED] [SEEDS] [STEPS]
 */
import { randomRun } from "../combined/core/random.ts"
import { stopClock } from "../combined/core/world.ts"
import { rust, rustChecked } from "./version.ts"

const [first = 200, seeds = 6, steps = 20_000] = process.argv.slice(2).map(Number)
stopClock()
await Promise.all([rust.load!(), rustChecked.load!()])
let wrong = 0
for (let seed = first; seed < first + seeds; seed++) {
  const before = rustChecked.taken()
  const { bad, steps: made } = randomRun(rust, rustChecked, seed, steps)
  wrong += Number(bad.length > 0)
  console.log(seed, made, "steps,", rustChecked.taken() - before, "answered in Rust,", bad.length > 0 ? bad.join("\n  ") : "the same")
}
process.exit(wrong)
