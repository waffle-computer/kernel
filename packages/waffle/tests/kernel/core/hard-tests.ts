/**
 * One of the long parts of the suite `contract` in a process, with other sizes than there. `LAB_CORE_MODULES` names the modules.
 * `LAB_CORE=rust-checked bun tests/kernel/core/hard-tests.ts noted | stopped [SHARE OF [NAME]] | together [FIRST_SEED COUNT STEPS]`,
 * `files` with the same as `together`, `compare` with the same as `stopped`, and `between` with `rust-loads`. All but `between` also look at each store of `rust-checked`, see `store-check.ts`.
 */
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { CASES } from "../compare/cases.ts"
import { compareBoth } from "../hosts/compare.ts"
import { stopClock } from "../world.ts"
import { between } from "./between.ts"
import { coreFile } from "./files.ts"
import { noted } from "./noted.ts"
import { stopped } from "./stopped.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { FILES } from "./together-files.ts"
import { together } from "./together.ts"
import { chooseCore } from "./version.ts"

const [kind = "", ...rest] = process.argv.slice(2)
const [a, b, c] = rest.map(Number)
const choose = (): Promise<void> => chooseCore(process.env.LAB_CORE, coreFile)
/** Every `of`-th case of the comparison, or the one that is named. */
async function compared(share: number, of: number, only = ""): Promise<PartResult> {
  const names = Array.from(CASES.keys()).filter((name, i) =>
    only ? name === only : i % of === share,
  )
  const bad: string[] = []
  for (const name of names)
    bad.push(...(await compareBoth(name, coreFile)).bad.map((text) => `${name}: ${text}`))
  return { text: `${names.length} cases on both`, bad }
}
stopClock()
/** These have TypeScript beside it, and choose for themselves. */
const HAVE_BOTH = ["together", "files", "compare"]
if (!HAVE_BOTH.includes(kind)) await choose()
if (kind !== "between") await checkStores(process.env.LAB_CORE)
const run = {
  between,
  noted,
  stopped: () => stopped(a ?? 0, b ?? 1, rest[2]),
  compare: () => compared(a ?? 0, b ?? 1, rest[2]),
  together: () => together(a ?? 1, b ?? 10, c ?? 3000, choose, true),
  files: () => together(a ?? 1, b ?? 10, c ?? 3000, choose, true, FILES),
}[kind]
if (!run) throw new Error("between, noted, stopped, compare, together or files?")
const { text, bad: found } = await run()
await saveReached()
const bad = found.concat(Array.from(strayStores))
console.log(bad.length === 0 ? `ok: ${text}` : `WRONG\n${bad.slice(0, 60).join("\n")}\n${text}`)
process.exit(bad.length === 0 ? 0 : 1)
