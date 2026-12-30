/**
 * The table of memory groups in the core: what each call does, a Worker that ends before any of its stores, and many calls in any
 * order. `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/memory-groups.ts [FROM-TO]`, with the seeds for the last part.
 */
import { positiveCount } from "./counts.ts"
import { buildOf, coreNamed, Core } from "./builds.ts"
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { coreFile } from "./files.ts"
import { fixedCases } from "./memory-groups/cases.ts"
import { randomRun } from "./memory-groups/random.ts"
import { stopEverywhere } from "./memory-groups/stops.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"

const STEPS = 400
const range = process.argv[2] ?? "0-200"
if (!/^\d+(-\d+)?$/.test(range)) throw new Error("expected seeds FROM-TO")
const [first, last = "200"] = range.split("-")
const from = Number(first)
const to = positiveCount(last, "end of the seed range")
if (!Number.isSafeInteger(from) || from >= to) throw new Error("expected a nonempty seed range")
const core = coreNamed(process.env.LAB_CORE)
if (core === Core.TYPESCRIPT) throw new Error("only the core in Rust has memory groups")
await checkStores(core)
const code = await WebAssembly.compile(await buildOf(core, coreFile)(CORE_FILE))
const wrong = fixedCases(code)
const said: string[] = []
if (core !== Core.RUST) {
  const { steps, undone, wrong: stopped } = stopEverywhere(code)
  wrong.push(...stopped)
  said.push(`stopped ${steps} times, ${undone} of them undone`)
}
for (let seed = from; seed < to; seed++) wrong.push(...randomRun(code, seed, STEPS))
said.push(`${to - from} random runs of ${STEPS} calls`)
wrong.push(...strayStores)
await saveReached()
/** The first things that went wrong in each case, because one mistake shows at many of its steps. */
const firstOfEach = Array.from(Map.groupBy(wrong, (line) => line.split(":")[0]).values()).flatMap(
  (lines) => lines.slice(0, 3),
)
console.log(
  wrong.length === 0 ? `ok: ${said.join(", ")}` : `WRONG\n${firstOfEach.slice(0, 40).join("\n")}`,
)
process.exit(wrong.length === 0 ? 0 : 1)
