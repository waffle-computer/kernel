/** Run the cases with the released `git` and `rg` under Bun, in one Worker. With arguments, run those scripts instead. */
import { boot, type Cases, runCases } from "../combined/check.ts"
import { GIT_CASES } from "./git-cases.ts"

const HANG_MS = 30_000
const lines: string[] = []
const host = await boot(process.env.TRACE ? (line) => void lines.push(line) : undefined)
const scripts = process.argv.slice(2)
const cases: Cases = scripts.length > 0 ? scripts.map((script) => [script, undefined] as const) : GIT_CASES
process.exit(await runCases(host, cases, lines, HANG_MS))
