/**
 * A hidden page has given its volume away. A Worker for programs stands still with the kernel's lock, in the middle of a change. The disk
 * Worker, a real one on another thread, wants that lock too, because it looks whether something is unsaved. It gets it once the page has
 * taken it from the stuck Worker, and the page may do that when the browser says that this one is gone.
 */
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test"
import { System } from "../../../kernel/page/system.ts"
import { G } from "../../../kernel/tables/layout.ts"
import { FileState, Head } from "../../../kernel/tables/store.ts"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { AskedLocks, LingeringWorker, OnSetup, SavingDisk, until } from "../page/exiting.ts"
import { PlayedClock, playNoPrograms } from "../page/played.ts"
import { besideOf, chosenCore } from "../page/systems.ts"
import { chooseForFile } from "../scene.ts"
import { type HeldVolume, letOn, newSigns, Sign } from "./held-disk.ts"

await chooseForFile(afterAll)

const STUCK = 1
/** No kernel has so many blocks. */
const UNFINISHED = 77
/** What a program has changed since the volume was given away. */
const LATE = "/late"
const VALUE = 7
const LATE_BYTES = new Uint8Array(4096).fill(VALUE)
/** The page has waited for the lock for as long as it does before it ends its Workers. */
const FIRST_WAIT_MS = 1001
const SAVE_LIMIT_MS = 3000
/** What the disk Worker says of a change that nobody saves. The disk has refused nothing. */
const UNSAVED = 0

/** The real one, as the page's own. */
class HeldDisk extends SavingDisk {
  readonly signs = newSigns()
  private thread: Worker | undefined
  constructor(private readonly isTaken: boolean) {
    super()
  }
  protected override mount(): void {
    const { memory, at } = this.setup!
    const { signs, isTaken } = this
    this.thread = new Worker(new URL("held-disk.ts", import.meta.url))
    this.thread.onmessage = () => this.onmessage!({ data: { ready: 1, lostSince: undefined } })
    this.thread.postMessage({ memory, at, signs, seeks: LATE, isTaken } satisfies HeldVolume)
  }
  override terminate(): void {
    this.thread?.terminate()
    super.terminate()
  }
  sign(which: Sign): number {
    return Atomics.load(this.signs, which)
  }
  /** `work` makes it save and close the file. It stands still before it says so. */
  async heldAfter(work: () => unknown): Promise<void> {
    const held = this.sign(Sign.HELD)
    work()
    await until(() => this.sign(Sign.HELD) !== held)
  }
}

let workers: LingeringWorker[]
let disk: HeldDisk
let system: System
let clock: PlayedClock | undefined
let restore = (): void => {}
beforeEach(() => {
  workers = []
  clock = undefined
  restore = playNoPrograms()
})
afterEach(async () => {
  clock?.end()
  for (const worker of workers) worker.vanish()
  disk.terminate()
  disk.vanish()
  await system.stop().catch(() => {})
  restore()
})
function program(): Worker {
  const worker = new LingeringWorker(OnSetup.Ready)
  workers.push(worker)
  return worker as unknown as Worker
}
const blocks = (): number => system.kernel.words[G.Blocks]!
const state = (): FileState => fileState(system.files.w)

/** Answers what the word said that the stuck Worker was changing. `isTaken`: somebody else keeps the volume. */
async function stuckWhileAway(isTaken = false): Promise<number> {
  disk = new HeldDisk(isTaken)
  system = await System.boot({
    ...chosenCore,
    name: "stuck-worker",
    volume: "one",
    warm: STUCK + 1,
    workers: STUCK + 1,
    locks: new AskedLocks(),
    saveLimitMs: SAVE_LIMIT_MS,
    sources: { program, lanes: program, runner: program, disk: () => disk as unknown as Worker },
  })
  await disk.heldAfter(() => letGo(system.files.w))
  expect(hasUnsaved(system.files)).toBe(false)
  besideOf(system).root.put(LATE, LATE_BYTES)
  const before = blocks()
  const keeper = new LockKeeper(system, STUCK)
  keeper.take()
  keeper.cutOff(G.Blocks, UNFINISHED)
  letOn(disk.signs)
  // Nobody else asks for the lock now.
  await until(() => state() === FileState.CLOSED && keeper.isMarked)
  return before
}

test.each([
  { when: "before", isFirst: true },
  { when: "after", isFirst: false },
])(
  "a hidden page is seen again $when it takes the lock from a stuck Worker: the half change is undone, and the late one is saved",
  async ({ isFirst }) => {
    const before = await stuckWhileAway()
    const { w } = system.files
    if (isFirst) takeBack(w)
    workers[STUCK]!.vanish()
    // The page can hear of that change already, whether it is seen or not.
    await until(() => disk.sign(Sign.TOLD) > 0)
    expect(disk.sign(Sign.REFUSAL)).toBe(UNSAVED)
    expect(blocks()).toBe(before)
    if (!isFirst) takeBack(w)
    await until(() => state() === FileState.OPEN && !hasUnsaved(system.files))
    let stopping: Promise<boolean> | undefined
    await disk.heldAfter(() => (stopping = system.stop()))
    letOn(disk.signs)
    expect(await stopping).toBe(true)
    expect(disk.sign(Sign.FOUND)).toBe(VALUE)
  },
)

/** The page ends, and nobody has taken the lock back yet. Its time stands still from now on. */
async function leave(): Promise<Promise<boolean>[]> {
  clock = new PlayedClock()
  const stopping = system.stop()
  clock.now += FIRST_WAIT_MS
  await until(() => workers.every(({ isEnded }) => isEnded))
  expect(holderOf(system)).toBe(STUCK + 1)
  workers[STUCK]!.vanish()
  // In a list, or this would wait for it.
  return [stopping]
}
/** Somebody sleeps until the volume's file is in another state. Being woken does no harm. */
const isWaitedFor = (): boolean => Atomics.notify(system.files.w, Head.FILE_STATE) > 0

test("a hidden page ends beside a stuck Worker: it needs no more time once that one is gone, and says that the late change is lost", async () => {
  const before = await stuckWhileAway()
  const [stopping] = await leave()
  expect(await stopping).toBe(false)
  expect(system.isCutShort).toBe(false)
  expect(system.saveFailure).toBe("The volume closed with unsaved changes.")
  expect(blocks()).toBe(before)
  expect(disk.sign(Sign.FOUND)).toBeLessThan(0)
})

test("so does a page that was just seen again while somebody else keeps the volume, but it waits for the volume as long as for any last save", async () => {
  const before = await stuckWhileAway(true)
  takeBack(system.files.w)
  const [stopping] = await leave()
  let isOver = false
  void stopping!.then(() => (isOver = true))
  await until(() => isWaitedFor() || isOver)
  expect(isOver).toBe(false)
  clock!.now += SAVE_LIMIT_MS + 1
  expect(await stopping).toBe(false)
  expect(system.isCutShort).toBe(false)
  expect(system.saveFailure).toBe("The page was waiting to get the volume back.")
  expect(blocks()).toBe(before)
})
