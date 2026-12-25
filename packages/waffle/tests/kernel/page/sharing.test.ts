/**
 * When a Worker that computes takes another program from the queue, and when it leaves that one to a Worker that is only starting.
 * Real tables, and Workers that the test speaks for.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { packStart } from "../../../kernel/worker/start-request.ts"
import { HOME, Kernel, NONE, PAGE_OWNER, QUEUE_BASE, startFor } from "../core.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"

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
  // The Worker for lanes is there too, and takes no programs.
  const booting = System.boot({
    workers: WORKERS,
    locks: new PlayedLocks(),
    sources: { program, lanes: program },
    host: { lanes: ["none"] },
    onError: (error) => failures.push(error),
  })
  for (let count = 1; count <= 2; count++) {
    await arrival(count)
    workers[count - 1]!.onmessage!({ data: { ready: true } })
  }
  system = await booting
  first = new Kernel(system.memory, system.at, HOME)
  first.begin()
  self = system.kernel.createHost(PAGE_OWNER)
  queue(1)
  take()
  first.setActive(1)
  workers = []
})
afterEach(async () => {
  await system.stop()
  restore()
})
async function arrival(count: number): Promise<void> {
  while (workers.length < count) await Bun.sleep(1)
}
/** The page starts so many programs at once. */
const queue = (count: number): number[] =>
  Array.from({ length: count }, () => startFor(system.kernel, self, START))
/** The first Worker takes one of them. */
const take = (): void => first.finishJob(first.nextJob())
/** Whether the first Worker would take another program if all had waited for so long. */
function shares(waitedMs: number): boolean {
  const { words, procHigh } = first
  const now = words.slice(QUEUE_BASE, QUEUE_BASE + procHigh)
  for (let slot = 0; slot < procHigh; slot++)
    words[QUEUE_BASE + slot]! += first.queueTime(slot) - waitedMs
  const answer = first.mayShare
  words.set(now, QUEUE_BASE)
  return answer
}
const sharing = (): boolean[] => [SOON_MS, LATE_MS, TOO_LATE_MS].map(shares)

test("while the page has started nobody, a program that waits is taken after a moment", () => {
  queue(2)
  expect(sharing()).toEqual([false, true, true])
})
test("programs wait for the Workers that the page is starting, but not for ever", async () => {
  queue(2)
  first.demandWorker()
  await arrival(2)
  expect(sharing()).toEqual([false, false, true])
})
test("a program for which no Worker is on its way doesn't wait for those of others", async () => {
  queue(3)
  first.demandWorker()
  await arrival(2)
  expect(sharing()).toEqual([false, true, true])
  take()
  expect(sharing()).toEqual([false, false, true])
})
test("programs that waited for a Worker share the others as soon as its start has failed", async () => {
  queue(1)
  first.demandWorker()
  await arrival(1)
  expect(sharing()).toEqual([false, false, true])
  workers[0]!.onerror!({ message: "" })
  while (failures.length === 0) await Bun.sleep(1)
  expect(sharing()).toEqual([true, true, true])
})
test("nobody waits for a Worker whose start has failed when others start after it", async () => {
  queue(2)
  first.demandWorker()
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
  first.demandWorker()
  await arrival(2)
  const failedAt = performance.now()
  const clock = spyOn(performance, "now").mockReturnValue(failedAt)
  try {
    for (const worker of workers) worker.onerror!({ message: "" })
    while (system.remotes.size > 2) await Bun.sleep(1)
    take()
    // Only the next look is still in the pause.
    clock.mockReturnValue(failedAt + PAUSE_MS).mockReturnValueOnce(failedAt + PAUSE_MS - 1)
    first.demandWorker()
    await arrival(3)
    queue(1)
    expect(sharing()).toEqual([false, true, true])
  } finally {
    clock.mockRestore()
  }
})
