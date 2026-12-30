/** Runs one part of a suite, with one browser or none. `run.ts` starts it, and nobody else has to. */
// The store keeps the first clock it sees. Cases that are compared stop it in hosts/clocks.ts.
import "../core/still-clock.ts"
import { appendFileSync } from "node:fs"
import { BrowserRunnerLifecycle } from "../../../testing/browser-runner-lifecycle.ts"
import { sharedMemoryNote } from "./folder.ts"
import type { Plan } from "./plan.ts"
import { SUITES } from "./suites.ts"
import { TestRun } from "./test-run.ts"

const plan = JSON.parse(process.argv[2]!) as Plan
const shared = process.env.WAFFLE_BROWSER_SHM_ROOT
if (shared) appendFileSync(sharedMemoryNote(plan.folder), `${shared}\n`)
const lifecycle = new BrowserRunnerLifecycle(plan.limitMs)
const run = new TestRun(plan, lifecycle)
let failure: unknown
try {
  await lifecycle.init()
  await SUITES[plan.suite]!.run(run)
  run.over()
} catch (error) {
  failure = error
  run.log(error instanceof Error ? (error.stack ?? String(error)) : String(error))
}
for (const close of run.closers)
  await close().catch((error: unknown) => {
    failure ??= error
    run.log(String(error))
  })
await lifecycle.close()
process.exit(failure ? 1 : 0)
