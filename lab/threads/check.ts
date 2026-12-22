/**
 * Run the cases with threads, or with the released `git` and `rg`, under Bun in one Worker. Usage: check.ts [threads|git] [SCRIPT]...
 * After a hang the rest runs in a new kernel, so one run shows everything that is wrong.
 */
import "../terminals/install.ts"
import { auditFiles } from "../combined/audit.ts"
import { boot, type Cases } from "../combined/check.ts"
import { type Result, sh } from "../combined/driver.ts"
import type { SuspendHost } from "../combined/suspend-host.ts"
import { GIT_CASES } from "./git-cases.ts"
import { THREAD_CASES } from "./thread-cases.ts"

const HANG_MS = Number(process.env.HANG_MS ?? 30_000)
const SHOWN_CALLS = Number(process.env.SHOWN ?? 40)
const [set = "threads", ...scripts] = process.argv.slice(2)
const known: Cases = set === "git" ? GIT_CASES : THREAD_CASES
const cases: Cases = scripts.length > 0 ? scripts.map((script) => [script, undefined] as const) : known
const lines: string[] = []
/** The long writes of `moves-cut` take less than a usual turn on a quick computer, and then nobody else runs in the middle. */
const SHORT_TURNS = { sliceMs: 0.2 }
const start = (): Promise<SuspendHost> => boot(process.env.TRACE ? (line) => void lines.push(line) : undefined, SHORT_TURNS, ["threads"])

let host = await start()
let bad = 0
for (const [script, out, status = 0] of cases) {
  lines.length = 0
  const got = await Promise.race([sh(host, script), new Promise<undefined>((resolve) => setTimeout(resolve, HANG_MS))])
  const wrong = got === undefined ? [`hangs\n${host.describe()}`] : auditFiles(host.kernel, host.files).concat(host.kernel.audit())
  if (out === undefined) console.log(JSON.stringify(got))
  if (wrong.length === 0 && isRight(got!, out, status)) continue
  bad++
  console.log(`${lines.slice(-SHOWN_CALLS).join("")}BAD ${JSON.stringify(script.slice(-120))}\n  got ${JSON.stringify(got)}\n  expected ${JSON.stringify(out)} ${status}\n  ${wrong.join("\n  ")}`)
  if (got === undefined) host = await start()
}
console.log(`${set}: ${cases.length - bad} of ${cases.length} right`, JSON.stringify(host.counters), JSON.stringify(host.shared.counts), JSON.stringify(host.kernel.counts()))
process.exit(bad)

function isRight(got: Result, out: string | undefined, status: number): boolean {
  return out === undefined || (got.out === out && got.status === status)
}
