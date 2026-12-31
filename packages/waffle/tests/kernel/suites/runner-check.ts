/** Cases that go wrong in every way, for the test of the runner itself. The list of suites leaves it out. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { LOCK_MISUSED } from "../core.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { siteOf } from "../runner/sites.ts"
import type { Suite } from "../runner/suite.ts"
import type { TestRun, Work } from "../runner/test-run.ts"

const LIMIT_MS = 20_000
const AT_LAST_MS = 2000
/** What a page says of the kernel's lock, whether a case runs or not. */
const MISUSE = `page error: ${LOCK_MISUSED}: 1 gives the lock back, and 2 has it`
/** More than what is shown of all that a page says. */
const MANY_LINES = 50
interface Check {
  readonly work: Work
  readonly known?: string
  /** What the page says before the case begins. */
  readonly before?: string
}
/** A file of the run. The process that a case leaves when it never ends has its path as an argument. */
export const LEFT_OPEN = "left-open"
/** What the log has of a case that never ends by itself. */
export const LAST_WORD = "it waits for nobody"
/** What the log has of a part that fails while it closes. */
export const CLOSE_FAILED = "it can't be closed"
/** Nobody waits for it, and its arguments show whose it is. */
function leaveProcess(run: TestRun): void {
  const file = join(run.plan.folder, LEFT_OPEN)
  writeFileSync(file, "")
  const command = ["setsid", "timeout", "300", "tail", "-f", file]
  Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore"] }).unref()
}
const untilStopped = (): Promise<void> =>
  new Promise((resolve) => void process.once("SIGTERM", () => resolve()))
/** Whether no other part of the run has asked this before. */
function isFirst(run: TestRun): boolean {
  try {
    writeFileSync(join(run.plan.folder, "first"), "", { flag: "wx" })
    return true
  } catch {
    return false
  }
}
/** What the page says last hides what it said first. */
function sayMisuse(run: TestRun): void {
  run.log(MISUSE)
  for (let line = 0; line < MANY_LINES; line++) run.log(`console: line ${line}`)
}
async function runnerCheck(run: TestRun): Promise<void> {
  const cases: Readonly<Record<string, Check>> = {
    right: { work: async () => undefined },
    wrong: { work: async () => "expected 1, got 2" },
    "known to fail": { work: async () => "as always", known: "nobody knows" },
    "fails no more": { work: async () => undefined, known: "it used to" },
    // Without a limit from outside it takes its time, and is right.
    "only slow by now": {
      async work(time) {
        const waitMs = time.atMost(AT_LAST_MS)
        await Bun.sleep(waitMs)
        if (waitMs === AT_LAST_MS) return undefined
        time.cut()
        return "not yet"
      },
      known: "it was slow",
    },
    "ends its process": { work: async () => process.exit(3) },
    "goes on after that": { work: async () => undefined },
    "never ends": {
      async work() {
        run.log(LAST_WORD)
        leaveProcess(run)
        await new Promise(() => {})
      },
    },
    // As in a browser: that is closed first, and the case hears of it as an error.
    "fails when it is stopped": {
      async work() {
        run.log(LAST_WORD)
        await untilStopped()
        return "the browser was closed"
      },
    },
    "fails in one part and hangs in another": {
      async work() {
        if (isFirst(run)) return "expected 5, got 6"
        await new Promise(() => {})
      },
    },
    "fails, and its part closes only once it is stopped": {
      async work() {
        run.closers.push(untilStopped)
        return "expected 7, got 8"
      },
    },
    "is over, but one closer fails and the next one waits": {
      async work() {
        run.closers.push(async () => {
          throw new Error(CLOSE_FAILED)
        }, untilStopped)
      },
    },
    "two faults": {
      async work() {
        sayMisuse(run)
        return "expected 3, got 4"
      },
    },
    "answers a misuse": {
      work: async () => Promise.reject(new Error(MISUSE)),
      known: "nobody knows",
    },
    "ends after a misuse": {
      async work() {
        sayMisuse(run)
        process.exit(3)
      },
    },
    "begins after a misuse": { work: async () => undefined, before: MISUSE },
    "misuse at the end": {
      async work() {
        run.closers.push(async () => run.log(MISUSE))
      },
    },
    "hangs after a misuse": {
      async work() {
        sayMisuse(run)
        leaveProcess(run)
        await new Promise(() => {})
      },
    },
  }
  const all = Object.entries(cases).map(([name, one]) => ({ name, ...one }))
  for (const { name, work, known, before } of run.choose(all)) {
    if (before) run.log(before)
    await run.test(name, work, { known })
  }
}
const suite: Suite = {
  about: "Cases that go wrong in every way",
  engines: [Engine.Bun],
  kernels: [Kernel.New],
  parts: ["1/1"],
  limitMs: LIMIT_MS,
  when: When.Change,
  site: siteOf,
  isHidden: true,
  run: runnerCheck,
}
export default suite
