/** The page's own process: its programs and pipes, also when somebody else has the lock between two steps of a call. */
import { comparisonKernel, createHost, endProcess } from "../../processes.ts"
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { Program, StartPlan } from "../../../../kernel/page/own/process.ts"
import { PipesInRust } from "../../../../kernel/core/pipes-in-rust.ts"
import { Errno, exited, G, NONE, P, PIPE_BUF, PROC_BASE } from "../../../../kernel/tables/layout.ts"
import type { Scheduler } from "../../../../kernel/core/host/scheduler.ts"
import { Kernel } from "../../core.ts"
import { LockKeeper } from "../../lock-keeper.ts"
import { workerOn } from "../beside.ts"
import { openPage, type OwnPage } from "../api/streams/page-process.ts"
import { chooseForFile } from "../../scene.ts"

await chooseForFile(afterAll)

const OTHER = 7
/** What a pipe holds. */
const ROOM = 64 * 1024
/** What Rust takes from the page in one step. */
const PIECE = 8 * 1024
const KILL = 9
const PLAN: StartPlan = {
  path: "/bin/none",
  argv: ["none"],
  env: {},
  cwd: "/",
  descriptors: [NONE, NONE, NONE],
}
/** The page has no such descriptor. */
const NOTHING_THERE: StartPlan = { ...PLAN, descriptors: [99, NONE, NONE] }
const never = new AbortController().signal
const goesOn = (): void => {}

let page: OwnPage
let other: Scheduler
let lock: LockKeeper
beforeEach(async () => {
  page = await openPage()
  other = workerOn(page.kernel.memory, page.kernel.at, OTHER, []).kernel
  lock = new LockKeeper(page.kernel, OTHER)
})
afterEach(() => page.stop())

/** Somebody who takes the lock as soon as the page has given it back, and has to be asked for it. */
class Rival {
  private hasLock = false
  take(): void {
    this.hasLock ||= lock.tryTake()
  }
  /** Whether there was something to give back. */
  giveBack(): boolean {
    const { hasLock } = this
    if (hasLock) lock.drop()
    this.hasLock = false
    return hasLock
  }
}
/** Takes the lock when the page has reserved the blocks for a start. In TypeScript the whole start is one step, so never. */
function afterReserving(): Rival {
  const kernel = page.core?.needed ?? comparisonKernel(page.kernel)
  const rival = new Rival()
  const reserve = kernel.reserve.bind(kernel)
  spyOn(kernel, "reserve").mockImplementation((slot, bytes) => {
    const block = reserve(slot, bytes)
    rival.take()
    return block
  })
  return rival
}
/** Takes it after each step of a write, until `moves` is over. */
async function afterSteps(moves: (rival: Rival) => Promise<void>): Promise<void> {
  const rival = new Rival()
  const { writeStep } = PipesInRust.prototype
  const steps = spyOn(PipesInRust.prototype, "writeStep").mockImplementation(function (
    this: PipesInRust,
    ...given
  ) {
    const count = writeStep.apply(this, given)
    rival.take()
    return count
  })
  await moves(rival).finally(() => steps.mockRestore())
}
/** Takes it when the next long read has copied its bytes and has not taken them yet. */
function afterCopy(): Rival {
  const rival = new Rival()
  const { copied } = PipesInRust.prototype
  spyOn(PipesInRust.prototype, "copied").mockImplementationOnce(function (
    this: PipesInRust,
    ...given
  ) {
    const bytes = copied.apply(this, given)
    rival.take()
    return bytes
  })
  return rival
}
/** No Worker is here to run the program, so this plays the one that does. */
const endedBy = (pid: number, signal: number): void => endProcess(other, other.find(pid), signal)
const bytesOf = (count: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length: count }, (_, at) => at % 251)
const onePipe = async (): Promise<readonly [number, number]> => (await page.process.pipes(1))[0]!

test("with the core in Rust, TypeScript makes no change for the page's programs and pipes", async () => {
  const { kernel, process } = page
  if (!page.core) return
  expect(kernel).not.toBeInstanceOf(Kernel)
  const starts = spyOn(page.core.needed, "startFor")
  const [read, write] = await onePipe()
  await process.give(write, bytesOf(100))
  await process.take(read, ROOM)
  await process.close(write)
  expect(await process.take(read, ROOM)).toBeUndefined()
  await process.close(read)
  const program = (await process.start(PLAN, never))!
  await program.signal(0)
  await program.endTree(KILL)
  endedBy(program.pid, KILL)
  expect(await program.over).toBe(KILL)
  await program.left
  await expect(process.startFirst(NOTHING_THERE, goesOn)).rejects.toMatchObject({
    errno: Errno.BADF,
  })
  expect((await process.startFirst(PLAN, goesOn))!.pid).toBe(1)
  await process.endPrograms()
  await process.stop()
  expect(starts).toHaveBeenCalledTimes(3)
  starts.mockRestore()
})
test("what the page writes into a pipe comes out of it, however long it is", async () => {
  const { process } = page
  const [read, write] = await onePipe()
  for (const count of [0, 1, PIPE_BUF, 8191, 8192, 8193, 30_000, ROOM]) {
    const sent = bytesOf(count)
    expect(await process.give(write, sent)).toBe(count)
    if (count > 0) expect(await process.take(read, ROOM)).toEqual(sent)
  }
  const all = bytesOf(ROOM + 5000)
  expect(await process.give(write, all)).toBe(ROOM)
  expect(await process.take(read, 10_000)).toEqual(all.slice(0, 10_000))
  expect(await process.take(read, ROOM)).toEqual(all.slice(10_000, ROOM))
})
test("a read waits for the first bytes, and a write for the first room", async () => {
  const { process } = page
  const [read, write] = await onePipe()
  const taken = process.take(read, ROOM)
  await process.give(write, bytesOf(3))
  expect(await taken).toEqual(bytesOf(3))
  await process.give(write, bytesOf(ROOM))
  const given = process.give(write, bytesOf(10))
  await process.take(read, PIPE_BUF)
  expect(await given).toBe(10)
})
test("an end that is not there, and one that nobody has the other end of", async () => {
  const { process } = page
  const [read, write] = await onePipe()
  await process.close(read)
  expect(await process.give(write, bytesOf(1))).toBe(-64)
  await expect(process.take(read, 1)).rejects.toThrow("read")
  await process.close(write)
  expect(await process.give(write, bytesOf(1))).toBe(-8)
})
test("somebody has the lock in the middle of a long write and a long read: what went through counts once", async () => {
  const { process, core } = page
  if (!core) return
  const [read, write] = await onePipe()
  const sent = bytesOf(30_000)
  await afterSteps(async (rival) => {
    for (let at = 0, count = 0; at < sent.length; at += count) {
      count = await process.give(write, sent.subarray(at))
      expect(count).toBe(Math.min(sent.length - at, PIECE))
      expect(rival.giveBack()).toBe(true)
    }
  })
  const rival = afterCopy()
  const taking = process.take(read, ROOM)
  await Bun.sleep(5)
  expect(rival.giveBack()).toBe(true)
  expect(await taking).toEqual(sent)
})
test("somebody has the lock between two steps of a start: it goes on, and leaves nothing behind", async () => {
  const { process, core } = page
  const before = page.counts()
  const rival = afterReserving()
  const starting = process.start(PLAN, never)
  await Bun.sleep(5)
  expect(rival.giveBack()).toBe(core !== undefined)
  const program = (await starting)!
  expect(program.pid).toBeGreaterThan(0)
  expect((page.core?.needed ?? comparisonKernel(page.kernel)).reserve).toHaveBeenCalledTimes(
    core ? 1 : 0,
  )
  endedBy(program.pid, KILL)
  expect(await program.over).toBe(KILL)
  await program.left
  expect(page.counts()).toEqual(before)
})
test("a start that nobody wants any more between two steps leaves nothing behind", async () => {
  const { process, core } = page
  if (!core) return
  const before = page.counts()
  const rival = afterReserving()
  const stop = new AbortController()
  const starting = process.start(PLAN, stop.signal)
  await Bun.sleep(5)
  stop.abort()
  expect(rival.giveBack()).toBe(true)
  expect(await starting).toBeUndefined()
  expect(page.counts()).toEqual(before)
})
test("one wake reports all twelve programs that ended while the lock was busy", async () => {
  const before = page.counts()
  const programs: Program[] = []
  for (let i = 0; i < 12; i++) programs.push((await page.process.start(PLAN, never))!)
  const statuses = programs.map((_, i) => exited(i + 1))
  const heard: number[][] = programs.map(() => [])
  const reports = programs.map(({ over }, i) => over.then((status) => heard[i]!.push(status)))
  for (const [i, program] of programs.entries()) endedBy(program.pid, statuses[i]!)
  lock.take()
  try {
    expect(await lock.isAskedFor()).toBe(true)
    expect(heard.flat()).toEqual([])
  } finally {
    lock.drop()
  }

  // The page collects every status before it checks the first tree. A later timer must not hide a missed child.
  const trees = programs.map(({ left }) => left)
  await Promise.race(trees)
  const first = heard.map((codes) => codes.slice())
  await Promise.all(trees)
  await Promise.all(reports)
  const expected = statuses.map((status) => [status])
  expect(first).toEqual(expected)
  expect(heard).toEqual(expected)
  expect(page.counts()).toEqual(before)
})

test("process number 1 has that number from the start, and there is one", async () => {
  const { kernel, process } = page
  const other = (await process.start(PLAN, never))!
  const first = (await process.startFirst(PLAN, goesOn))!
  const slot = kernel.find(1)
  expect(first.pid).toBe(1)
  expect(kernel.words[G.First]).toBe(slot + 1)
  expect([P.Group, P.Session].map((field) => kernel.proc(slot, field))).toEqual([1, 1])
  await expect(process.startFirst(PLAN, goesOn)).rejects.toMatchObject({ errno: Errno.EXIST })
  expect(kernel.words[G.First]).toBe(slot + 1)
  const parent = kernel.proc(kernel.find(other.pid), P.Parent)
  const pids = [other.pid, (await process.start(PLAN, never))!.pid, kernel.proc(parent, P.Pid)]
  expect(new Set(pids.concat(1)).size).toBe(4)
})
test("a start of process number 1 that is refused leaves the number free, and nobody else gets it", async () => {
  const { kernel, process } = page
  const before = page.counts()
  await expect(process.startFirst(NOTHING_THERE, goesOn)).rejects.toMatchObject({
    errno: Errno.BADF,
  })
  expect(kernel.words[G.First]).toBe(0)
  expect(page.counts()).toEqual(before)
  expect((await process.start(PLAN, never))!.pid).toBeGreaterThan(1)
  expect((await process.startFirst(PLAN, goesOn))!.pid).toBe(1)
})
test("somebody has the lock between two steps of the start of process number 1", async () => {
  const { process, core } = page
  const rival = afterReserving()
  const starting = process.startFirst(PLAN, goesOn)
  await Bun.sleep(5)
  expect(rival.giveBack()).toBe(core !== undefined)
  expect((await starting)!.pid).toBe(1)
})
test("the page gives everything up: every Worker is told to stop, and whoever sleeps is woken", () => {
  const { kernel } = page
  const wakeAt = PROC_BASE + createHost(other, OTHER) * P.WORDS + P.Wake
  const before = kernel.words[wakeAt]
  if (page.core) expect(page.core.needed.dismissAll()).toBe(true)
  else kernel.dismissAll()
  expect(kernel.words[wakeAt]).not.toBe(before)
  expect(lock.tryTake()).toBe(false)
})
