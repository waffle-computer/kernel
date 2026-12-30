/**
 * When a Worker that computes takes another program from the queue, and when it leaves that one to a Worker that is only starting.
 * Real tables, and Workers that the test speaks for.
 */
import { StartingInRust } from "../../../kernel/core/starting-in-rust.ts"
import { inTypeScript } from "../../../kernel/page/own/page-in-typescript.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { createHost, startFor } from "../processes.ts"
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { packStart } from "../../../kernel/worker/start-request.ts"
import { HOME, NONE, PAGE_OWNER } from "../../../kernel/tables/layout.ts"
import type { Kernel } from "../core.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { chosenCore, workerOf } from "./systems.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const WORKERS = 3
/** The page may just not have come to it. */
const SOON_MS = 50
/** The page has had time to start a Worker, if it can. */
const LATE_MS = 200
/** No Worker takes that long to start, unless something is wrong. */
const TOO_LATE_MS = 2_000
/** So long after a failed start the page tries again. */
const PAUSE_MS = 250
const USER = 1000
const START = packStart({
  path: "/bin/any",
  argv: ["any"],
  env: {},
  cwd: "/",
  uid: USER,
  gid: USER,
  descriptors: [NONE, NONE, NONE],
})

let restore = (): void => {}
let system: System
let failures: unknown[]
let workers: PlayedWorker[]
/** The first Worker, where a program computes all the time. */
let first: Kernel
let jobs: WorkerJobs
/** Whoever starts programs for the page. */
let self: number
beforeEach(async () => {
  restore = playNoPrograms()
  failures = []
  workers = []
  const program = (): Worker => {
    const worker = new PlayedWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  const booting = System.boot({
    ...chosenCore,
    workers: WORKERS,
    locks: new PlayedLocks(),
    sources: { program, lanes: program },
    onError: (error) => failures.push(error),
  })
  await begins(1)
  system = await booting
  // The Worker for lanes is there too, and takes no programs.
  const opening = system.openLanes()
  await begins(2)
  await opening
  first = workerOf(system, HOME)
  jobs = new WorkerJobs(first)
  jobs.begin()
  self = system.core ? system.core.newProcess() : createHost(inTypeScript(system.kernel), PAGE_OWNER)
  expect(self).toBeGreaterThanOrEqual(0)
  queue(1)
  take()
  jobs.setActive(1)
  workers = []
})
afterEach(async () => {
  await system.stop()
  restore()
})
async function arrival(count: number): Promise<void> {
  while (workers.length < count) await Bun.sleep(1)
}
/** The one that comes as number `count` says that it is ready. */
async function begins(count: number): Promise<void> {
  await arrival(count)
  workers[count - 1]!.onmessage!({ data: { ready: true } })
}
/** The page starts so many programs at once. */
const queue = (count: number): number[] =>
  Array.from({ length: count }, () => {
    const pid = system.core
      ? new StartingInRust(system.core, self, START, false).begin()
      : startFor(inTypeScript(system.kernel), self, START)
    expect(pid).toBeGreaterThan(0)
    return pid
  })
/** The first Worker takes one of them. */
const take = (): void => jobs.finishJob(jobs.nextJob())
/** Whether the first Worker would take another program if all had waited for so long, however slow the computer is. */
function shares(waitedMs: number): boolean {
  const waited = spyOn(first, "queueTime").mockReturnValue(waitedMs)
  const answer = first.mayShare
  waited.mockRestore()
  return answer
}
const sharing = (): boolean[] => [SOON_MS, LATE_MS, TOO_LATE_MS].map(shares)

test("while the page has started nobody, a program that waits is taken after a moment", () => {
  queue(2)
  expect(sharing()).toEqual([false, true, true])
})
test("programs wait for the Workers that the page is starting, but not for ever", async () => {
  queue(2)
  jobs.demandWorker()
  await arrival(2)
  expect(sharing()).toEqual([false, false, true])
})
test("a program for which no Worker is on its way doesn't wait for those of others", async () => {
  queue(3)
  jobs.demandWorker()
  await arrival(2)
  expect(sharing()).toEqual([false, true, true])
  take()
  expect(sharing()).toEqual([false, false, true])
})
test("programs that waited for a Worker share the others as soon as its start has failed", async () => {
  queue(1)
  jobs.demandWorker()
  await arrival(1)
  expect(sharing()).toEqual([false, false, true])
  workers[0]!.onerror!({ message: "" })
  while (failures.length === 0) await Bun.sleep(1)
  expect(sharing()).toEqual([true, true, true])
})
test("nobody waits for a Worker whose start has failed when others start after it", async () => {
  queue(2)
  jobs.demandWorker()
  await arrival(2)
  for (const worker of workers) worker.onerror!({ message: "" })
  // The first one for programs and the one for lanes stay.
  while (system.remotes.size > 2) await Bun.sleep(1)
  take()
  await arrival(3)
  queue(1)
  expect(sharing()).toEqual([false, true, true])
})
test("nor when the pause after a failed start ends while the page looks at it", async () => {
  queue(2)
  jobs.demandWorker()
  await arrival(2)
  const failedAt = performance.now()
  const clock = spyOn(performance, "now").mockReturnValue(failedAt)
  try {
    for (const worker of workers) worker.onerror!({ message: "" })
    while (system.remotes.size > 2) await Bun.sleep(1)
    take()
    // Only the next look is still in the pause.
    clock.mockReturnValue(failedAt + PAUSE_MS).mockReturnValueOnce(failedAt + PAUSE_MS - 1)
    jobs.demandWorker()
    await arrival(3)
  } finally {
    clock.mockRestore()
  }
  queue(1)
  expect(sharing()).toEqual([false, true, true])
})
