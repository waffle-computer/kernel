/** Inspect proposed answers with the current rollback schedule before replacing the file. */
import { writeFileSync } from "node:fs"
import { HISTORY_FILE, type Proposal, RECORDED } from "./proc-history.ts"
import { buildPackage, PackageScript } from "../runner/package-files.ts"

const WRITE = "--write"
const SHOW = "--show"
const args = process.argv.slice(2)
const [option, seedText, stepText] = args
const seed = Number(seedText)
const step = Number(stepText)
const show = option === SHOW && args.length === 3
const write = option === WRITE && args.length === 1
if (args.length && !write && !show) throw new Error("expected --write or --show SEED STEP")
if (
  show &&
  (!Number.isInteger(seed) ||
    seed < 1 ||
    seed > RECORDED ||
    !Number.isSafeInteger(step) ||
    step < 0)
)
  throw new Error("expected a recorded seed and a nonnegative step")

let changes = 0
const proposal: Proposal = {
  rows: [],
  show: show ? { seed, step } : undefined,
  report(message, changed) {
    console.log(message)
    if (changed) changes++
  },
}
// First, because everything else takes only the kernel of the build that it finds when it is imported.
await buildPackage(PackageScript.KERNEL)
const { Core } = await import("./builds.ts")
process.env.LAB_CORE ??= Core.CHECKED
const { runNames } = await import("./proc-names.ts")
await runNames(proposal)
if (proposal.rows.length !== RECORDED) throw new Error("incomplete proc history")
console.log(`${changes} changed steps in ${RECORDED} seeds`)
if (write) writeFileSync(HISTORY_FILE, proposal.rows.join("\n") + "\n")
else if (changes) process.exitCode = 1
