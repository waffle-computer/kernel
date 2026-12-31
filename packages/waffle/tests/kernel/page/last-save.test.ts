/**
 * The last save beside a Worker that stands still with the kernel's lock, in the middle of a change. The page may only take the lock back
 * once the browser has said that this Worker is gone. The tables are real, and the Workers, the browser's locks and the time are played.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { DISK_OWNER, G, HOME } from "../../../kernel/tables/layout.ts"
import { isLetGo } from "../../../store/disk/disk-hold.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { isInRust } from "../core/files.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import { BROKEN, noteBroken, uncaughtIn } from "./broken-note.ts"
import {
  AskedLocks,
  change,
  finishSave,
  heardOn,
  LingeringWorker,
  OnSetup,
  SavingDisk,
  takesAll,
  until,
} from "./exiting.ts"
import { PlayedClock, playNoPrograms } from "./played.ts"
import { chosenCore, workerOf } from "./systems.ts"

await chooseForFile(afterAll)

const SECOND = 1
const NAME = "last-save"
/** No kernel has so many blocks. */
const UNFINISHED = 77
/** The page has waited for the lock for as long as it does while nobody was told to end. */
const FIRST_WAIT_MS = 1001
/** Chromium ends a script that computes two seconds after `terminate`, and the page hears of it some time later. */
const FORCED_MS = 2500
/** Longer than a stop with the usual limits waits for the end of its Workers before it begins its last wait. */
const FULL_WAIT_MS = 4001
/** The same for that last one. */
const LAST_WAIT_MS = 1001
/** Some turns of the page, and far less than the last wait. */
const LATE_MS = 20
/** An app gives its disk only so long. */
const SHORT_MS = 100
/** A stop that needs the time to go on doesn't end by then. */
const HANG_MS = 10_000

let locks: AskedLocks
let workers: LingeringWorker[]
let disks: SavingDisk[]
let onSetup: OnSetup
let system: System
let clock: PlayedClock
let restore = (): void => {}
beforeEach(() => {
  locks = new AskedLocks()
  workers = []
  disks = []
  onSetup = OnSetup.Ready
  restore = playNoPrograms()
})
afterEach(async () => {
  clock.end()
  for (const worker of workers) worker.vanish()
  for (const disk of disks) disk.vanish()
  finishSave(system)
  await system.stop().catch(() => {})
  restore()
})
function program(): Worker {
  const worker = new LingeringWorker(onSetup)
  workers.push(worker)
  return worker as unknown as Worker
}
function disk(): Worker {
  const worker = new SavingDisk()
  disks.push(worker)
  return worker as unknown as Worker
}
/** A system with a changed file. From now on the time stands still. */
async function boot(options: SystemOptions = {}): Promise<void> {
  system = await System.boot({
    ...chosenCore,
    name: NAME,
    volume: "one",
    warm: SECOND + 1,
    workers: SECOND + 1,
    locks,
    sources: { program, lanes: program, runner: program, disk },
    ...options,
  })
  change(system)
  clock = new PlayedClock()
}
/** This Worker does nothing more, and its change is only half done. Answers what the word said that it was changing. */
function getsStuck(number: number): number {
  const before = blocks()
  const keeper = new LockKeeper(system, number)
  keeper.take()
  keeper.cutOff(G.Blocks, UNFINISHED)
  return before
}
const blocks = (): number => system.kernel.words[G.Blocks]!
const heard = (): Promise<void> => heardOn(locks)
/** So much time passes, and the page looks at it. */
async function pass(ms: number): Promise<void> {
  clock.now += ms
  const { looks } = clock
  await until(() => clock.looks > looks + 1 || isOver)
  await heard()
}
let isOver = false
function stop(): Promise<boolean> {
  isOver = false
  return system.stop().finally(() => (isOver = true))
}
/** All Workers were told to end, and nobody gives the lock back. An app with a shorter limit waits so long each time. */
async function passBothWaits(limitMs = FULL_WAIT_MS): Promise<void> {
  await pass(limitMs)
  expect(isOver).toBe(false)
  await pass(Math.min(limitMs, LAST_WAIT_MS))
}
/** `then` runs a while after now, and the page's clock shows that. */
function later(then: () => void): void {
  setTimeout(() => {
    clock.now += LATE_MS
    then()
  }, LATE_MS)
}
/** The page stands still for longer than it wants to wait. It finds the lock taken once more, and calls `then` after that look. */
async function sleepThroughEnd(number: number, then: (sayGone: () => void) => void): Promise<void> {
  const worker = workers[number]!
  const sayGone = locks.willSayLate(worker.lockName)
  worker.vanish()
  await heard()
  clock.now += FULL_WAIT_MS
  clock.onLook = () => {
    clock.onLook = () => {}
    then(sayGone)
  }
}
/** The disk Worker waits for the lock too, and gets it from the stuck one before the page looks again. It gives it back after a while. */
function diskIsNext(): void {
  const { kernel } = system
  const keeper = new LockKeeper(system, DISK_OWNER)
  const recover = kernel.recover.bind(kernel)
  kernel.recover = async (...given) => {
    const recovered = await recover(...given)
    keeper.take()
    later(() => {
      expectNoSave()
      keeper.drop()
    })
    return recovered
  }
}
/** `undefined` when the page neither asks the disk for its last save nor ends. */
const isSaved = (stopping: Promise<boolean>): Promise<boolean | void> =>
  Promise.race([takesAll(system, stopping), Bun.sleep(HANG_MS)])
/** Nobody has asked the disk for its last save. */
const expectNoSave = (): void => expect(isLetGo(system.files.w)).toBe(false)
/** Nor has anybody undone the half change of the stuck Worker. */
function expectUntouched(): void {
  expectNoSave()
  expect(blocks()).toBe(UNFINISHED)
}
const ORDERS = [
  { how: "the page was ending already", isKilled: true },
  { how: "nobody had ended before", isKilled: false },
]
/** The stop goes on until all Workers were told to end. */
async function stopUntilEnded(isKilled: boolean): Promise<Promise<boolean>[]> {
  if (isKilled) void system.kill(SECOND)
  const stopping = stop()
  await heard()
  expect(workers[HOME]!.isEnded).toBe(false)
  await pass(FIRST_WAIT_MS)
  await until(() => workers[SECOND]!.isEnded && workers[HOME]!.isEnded)
  // In a list, or this would wait for it.
  return [stopping]
}

test.each(ORDERS)(
  "a stuck Worker that $how goes some seconds after its end: its half change is undone, and all is saved",
  async ({ isKilled }) => {
    await boot()
    const before = getsStuck(SECOND)
    const [stopping] = await stopUntilEnded(isKilled)
    // The page looks at its clock on the way too.
    await pass(FORCED_MS / 2)
    await pass(FORCED_MS / 2)
    expect(isOver).toBe(false)
    expectUntouched()
    workers[SECOND]!.vanish()
    expect(await isSaved(stopping!)).toBe(true)
    expect(await stopping).toBe(true)
    expect(system.isCutShort).toBe(false)
    expect(blocks()).toBe(before)
    expect(holderOf(system)).toBe(0)
  },
)

test.each(
  ORDERS.flatMap((order) => [
    { ...order, options: {}, limit: "the usual time", limitMs: FULL_WAIT_MS },
    {
      ...order,
      options: { saveLimitMs: SHORT_MS },
      limit: "the time that the app gives its disk",
      limitMs: SHORT_MS + 1,
    },
  ]),
)(
  "a stuck Worker that $how never goes: after $limit the stop ends, nothing is touched or saved, and it says what is lost",
  async ({ isKilled, options, limitMs }) => {
    await boot(options)
    getsStuck(SECOND)
    const [stopping] = await stopUntilEnded(isKilled)
    await passBothWaits(limitMs)
    expect(await Promise.race([stopping, Bun.sleep(HANG_MS)])).toBe(false)
    expectUntouched()
    expect(system.isCutShort).toBe(true)
    expect(hasUnsaved(system.files)).toBe(true)
    expect(holderOf(system)).toBe(SECOND + 1)
    expect(system.saveFailure).toContain("Changes since the last completed save are lost.")
    expect(system.saveFailure).toContain("Reload the page before you open the workspace again.")
  },
)

test("a browser that refuses to say whether the stuck Worker is gone: nothing is touched or saved", async () => {
  await boot()
  getsStuck(SECOND)
  const uncaught = await uncaughtIn(async () => {
    const [stopping] = await stopUntilEnded(false)
    locks.refuse(workers[SECOND]!.lockName)
    await heard()
    // Nobody can hear of that any more.
    workers[SECOND]!.vanish()
    await passBothWaits()
    expect(await Promise.race([stopping, Bun.sleep(HANG_MS)])).toBe(false)
  })
  expect(uncaught).toEqual([])
  expectUntouched()
  expect(holderOf(system)).toBe(SECOND + 1)
})

test.each(ORDERS)(
  "a page that stood still for the whole wait hears some turns later that the stuck Worker that $how is gone: all is saved",
  async ({ isKilled }) => {
    await boot()
    const before = getsStuck(SECOND)
    const [stopping] = await stopUntilEnded(isKilled)
    await sleepThroughEnd(SECOND, later)
    expectUntouched()
    expect(await isSaved(stopping!)).toBe(true)
    expect(await stopping).toBe(true)
    expect(system.isCutShort).toBe(false)
    expect(blocks()).toBe(before)
  },
)

test("a page that stood still for the whole wait finds the lock with the disk Worker once the stuck one is gone: all is saved", async () => {
  await boot()
  const before = getsStuck(SECOND)
  diskIsNext()
  const [stopping] = await stopUntilEnded(false)
  // At once, so only the disk Worker holds the page up.
  await sleepThroughEnd(SECOND, (sayGone) => sayGone())
  expect(await isSaved(stopping!)).toBe(true)
  expect(await stopping).toBe(true)
  expect(system.isCutShort).toBe(false)
  expect(blocks()).toBe(before)
})

test("a Worker that ends gives the lock to another one that ends: nothing is saved before that one is gone too", async () => {
  await boot()
  const first = new LockKeeper(system, SECOND)
  first.take()
  const [stopping] = await stopUntilEnded(false)
  first.drop()
  const before = getsStuck(HOME)
  workers[SECOND]!.vanish()
  await heard()
  expectUntouched()
  expect(holderOf(system)).toBe(HOME + 1)
  workers[HOME]!.vanish()
  expect(await isSaved(stopping!)).toBe(true)
  expect(await stopping).toBe(true)
  expect(blocks()).toBe(before)
})

// In TypeScript no table is found broken.
test.skipIf(!isInRust())(
  "a broken table that is found while the page waits for a stuck Worker ends the wait, and nothing is saved",
  async () => {
    await boot()
    getsStuck(SECOND)
    const [stopping] = await stopUntilEnded(false)
    const said = stopping!.catch(String)
    noteBroken(system.kernel)
    expect(await Promise.race([said, Bun.sleep(HANG_MS)])).toContain(BROKEN)
    expectUntouched()
  },
)

test("a Worker that has not begun yet when the page ends it beside a stuck one may not begin any more", async () => {
  await boot({ warm: 1 })
  onSetup = OnSetup.Late
  const starting = system.start(SECOND)
  const late = workers[SECOND]!
  const isAllowed = (): boolean => workerOf(system, SECOND).isAllowed(late.birth)
  expect(isAllowed()).toBe(true)
  getsStuck(HOME)
  const [stopping] = await stopUntilEnded(false)
  // The page finds its Web Lock free, because it takes that only now.
  expect(locks.held.has(late.lockName)).toBe(false)
  expect(isAllowed()).toBe(false)
  workers[HOME]!.vanish()
  expect(await isSaved(stopping!)).toBe(true)
  expect(await stopping).toBe(true)
  await starting
})

test("a stop without a stuck Worker waits for no Worker's end: it is over although no time passes and nobody goes", async () => {
  await boot()
  void system.kill(SECOND)
  const stopping = stop()
  expect(await isSaved(stopping)).toBe(true)
  expect(await Promise.race([stopping, Bun.sleep(HANG_MS)])).toBe(true)
  expect(workers.map(({ isEnded, lockName }) => isEnded && locks.held.has(lockName))).toEqual([
    true,
    true,
  ])
})
