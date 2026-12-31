/**
 * A thread that forks holds the others while their memory is copied. Its Worker can be lost before it lets them go. Then they
 * leave with it, or go on in the next program when one of them has called exec, and nobody holds that one.
 */
import { afterAll, expect, test } from "bun:test"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { Job, P, Signal } from "../../../kernel/tables/layout.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootReleased, pageFor } from "../check.ts"
import { ProcessCalls } from "../processes.ts"
import { ProgramStarts } from "../program-start.ts"
import { testReleased } from "../program-tests.ts"
import { ALL_STEPS_HANG_MS, besideHost, chooseForFile, sceneOf, testSteps } from "../scene.ts"
import type { World } from "../world.ts"
import { condemn } from "./children.ts"
import { sh, type Terminal } from "./driver.ts"
import {
  atAnyStep,
  ended,
  exec,
  LAST,
  leave,
  outcome,
  recover,
  runs,
  scene,
  type Scene,
  type Thread,
  Who,
  WORKERS,
} from "./exec-scene.ts"
import { JOINED, joins } from "./threaded.ts"

await chooseForFile(afterAll)

const HANG_MS = 20_000
/** The Worker that is lost. */
const LOST = 1
const NEWLINE = Uint8Array.of(10)

async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(1)
}
/** A second thread for the program of `slot`, in the Worker of `other`. No other one has `program`. */
function threadBeside(kernel: Scheduler, slot: number, { jobs, programs }: World, program: number) {
  jobs.begin()
  jobs.addModule(program, Job.Thread)
  expect(new ProgramStarts(kernel).spawnThread(slot, program, 0)).toBeGreaterThan(0)
  const thread = jobs.nextJob()
  expect(kernel.proc(thread, P.Home)).toBe(slot)
  jobs.finishJob(thread)
  programs.setRunning(thread, true)
  return thread
}
testReleased(
  "the next program starts its threads and ends, though the one that held the others was lost",
  async () => {
    const host = await bootReleased()
    const { kernel } = host
    const { root } = await sceneOf(host)
    root.mkdir("/work")
    root.put("/work/next", joins, 0o755)
    let keys: Terminal | undefined
    let shown = ""
    const text = new TextDecoder()
    const running = sh(host, "echo $$; read line; exec ./next", {
      terminal: { rows: 24, columns: 80, onReady: (own) => void (keys = own) },
      stdout: (bytes) => void (shown += text.decode(bytes)),
    })
    await until(() => shown.includes("\n"))
    const slot = kernel.find(Number.parseInt(shown, 10))
    expect(slot).toBeGreaterThanOrEqual(0)

    const other = await besideHost(host, LOST)
    const thread = threadBeside(kernel, slot, other, host.image.entries.length)
    const replace = kernel.replace.bind(kernel)
    let hasHeld = false
    kernel.replace = (...given) => {
      hasHeld = other.processes.holdThreads(thread)
      replace(...given)
    }
    keys!.type(NEWLINE)
    await until(
      () => kernel.proc(slot, P.After) !== Job.None && kernel.proc(slot, P.FirstLeft) !== 0,
    )
    expect(hasHeld).toBe(true)
    const { page } = pageFor(host.files)
    await new Undertaker(page).find({ number: LOST, gone: Promise.resolve() })

    expect((await running).status).toBe(JOINED)
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)

const holdsOthers = ({ kernel, slot }: Thread): boolean =>
  new ProcessCalls(kernel).holdThreads(slot)
/** One thread holds the others when another one calls exec. */
const heldBy = (holder: Who, by: Who) => (): Scene => {
  const all = scene()
  expect(holdsOthers(all[holder])).toBe(true)
  exec(all[by])
  return all
}
/** What the next program is, and whether one of its threads can hold the others. */
function nextOf(all: Scene): string {
  const { page, next, slot } = all
  const threads = new ProcessCalls(next)
  const isFree = !page.mustHold(slot) && threads.holdThreads(slot)
  if (isFree) threads.releaseThreads(slot)
  return `${outcome(all)}, ${isFree ? "free" : "held"}`
}
for (const [holder, by] of [
  [Who.First, Who.Second],
  [Who.Second, Who.First],
  [Who.Second, Who.Third],
] as const)
  testSteps(
    `the Worker of the ${holder} thread, which holds the others, is ended at any step of leaving for the next program of the ${by} one`,
    async () => {
      for (const order of LAST)
        for (const gone of order)
          expect(await atAnyStep(heldBy(holder, by), nextOf, order, gone)).toEqual([
            `${runs()}, free`,
          ])
    },
    ALL_STEPS_HANG_MS,
  )

test("a thread that waits for a lost one to let it go leaves with the process", async () => {
  const all = scene()
  const { page, first, second, third } = all
  expect(holdsOthers(third)).toBe(true)
  expect(holdsOthers(second)).toBe(false)
  condemn(page, WORKERS.third)
  await recover(all, WORKERS.third)
  for (const thread of [first, second]) leave(thread)
  expect(outcome(all)).toBe(ended(Signal.KILL))
})
