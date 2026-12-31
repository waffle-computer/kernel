/**
 * The end of a system beside a Worker that may still be there, also while the disk has its last save to do. The shared memory counts
 * until the browser says that this Worker is gone. The tables are real, and the Workers and the browser's locks are played.
 */
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { createModuleWorker, type WorkerSource } from "../../../browser/worker/source.ts"
import type { DiskSetup, MemorySetup } from "../../../kernel/page/disk-messages.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { TableHolders } from "../../../kernel/page/memory/table-holders.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import {
  bytes,
  declareSharedMemoryPlatform,
  defaultSharedMemoryPlatform,
} from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { PAGE_BYTES } from "../../../memory/wasm-pages.ts"
import type { WorkerSetup } from "../../../kernel/worker/join.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { isLetGo, setFileState } from "../../../store/disk/disk-hold.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { answered } from "../../../store/disk/web-locks.ts"
import { Errno } from "../../../vfs/errno.ts"
import { Access, G, HOME, LANES } from "../../../kernel/tables/layout.ts"
import { Durable, END, FileState, Head } from "../../../kernel/tables/store.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { formatFiles, RustCore } from "../core.ts"
import { PAGES } from "../core/mapping-fixture.ts"
import { isInRust } from "../core/files.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { giveMemory } from "../given-memory.ts"
import { chooseForFile } from "../scene.ts"
import { beginPart, SIZE } from "../shared-memory/delivery/fixture.ts"
import { uncaughtIn } from "./broken-note.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { besideOf, chosenCore, workerOf } from "./systems.ts"

await chooseForFile(afterAll)

const SECOND = 1
const BYTES = 4096
const PROGRAM_WORKERS = 2
const NAME = "exit-proof"
/** Between two tries to collect a system. */
const PAUSE_MS = 20
const SECOND_MS = 1000
/** So many systems one after the other, and tries to collect them. */
const ABANDONED = 5
/** A leak keeps each one. The collector also keeps what an old word on the stack happens to name, as the last one or the one before. */
const STRAY = 2
const COLLECTIONS = 50

/** What a Worker does with the tables that the page sends it. */
const OnSetup = {
  Ready: "says that it can take programs",
  Silent: "says nothing",
  Late: "has them for a while before it takes its lock",
  Mounting: "takes its lock, and is not done with its files yet",
  Throw: "never gets them",
} as const
type OnSetup = (typeof OnSetup)[keyof typeof OnSetup]
const NO_MEMORY = "no memory for the message"

/** The browser frees its Web Lock only when the test says so, however long ago it was ended. */
class LingeringWorker extends PlayedWorker {
  lockName = ""
  constructor(private readonly onSetup: OnSetup) {
    super()
  }
  override postMessage(message?: unknown): void {
    if (!hasKey(message, "setup")) return super.postMessage(message)
    if (this.onSetup === OnSetup.Throw) throw new RangeError(NO_MEMORY)
    const { setup } = message as { readonly setup: Pick<WorkerSetup, "lockName"> }
    this.lockName = setup.lockName
    if (this.onSetup === OnSetup.Late) return
    this.takeLock()
    if (this.onSetup === OnSetup.Ready) this.onmessage!({ data: { ready: true } })
  }
  takeLock(): void {
    super.postMessage({ setup: { lockName: this.lockName } })
  }
  override terminate(): void {
    this.isEnded = true
  }
}
/** Mounts an empty volume, or keeps the files that are in memory. The test does its last save. */
class SavingDisk extends PlayedWorker {
  /** The name of the system that it is for. */
  systemName = ""
  private setup: DiskSetup | MemorySetup | undefined
  constructor(private readonly onSetup: OnSetup) {
    super()
  }
  override postMessage(message?: unknown): void {
    if (hasKey(message, "goAhead"))
      return this.onSetup === OnSetup.Mounting ? undefined : this.mount()
    // It may answer when it has let go, and only hears of the buffers of mapped files.
    if (this.setup) return
    if (this.onSetup === OnSetup.Throw) throw new RangeError(NO_MEMORY)
    this.setup = message as DiskSetup | MemorySetup
    this.systemName = this.setup.life
    if (this.onSetup === OnSetup.Late) return
    super.postMessage({ setup: { lockName: lifeLock(this.systemName) } })
    if (this.onSetup !== OnSetup.Silent) this.onmessage!({ data: { here: true } })
  }
  override terminate(): void {
    this.isEnded = true
  }
  private mount(): void {
    const { memory, at, name } = this.setup!
    if (name !== undefined) formatFiles(memory, at, Durable.NO)
    this.onmessage!({ data: { ready: 1, lostSince: undefined } })
  }
}
const hasKey = (message: unknown, key: string): boolean =>
  typeof message === "object" && message !== null && key in message

const noLocks = (): DOMException => new DOMException("no locks any more", "SecurityError")
/** A question that the page has asked, and how the browser refuses to answer it. */
interface Question {
  readonly name: string
  readonly refuse: () => void
}
/** Keeps the names that the page waits for, and can refuse to say when some of them are free, or say it late. */
class AskedLocks extends PlayedLocks {
  readonly asked: string[] = []
  private readonly open = new Set<Question>()
  private readonly refused = new Set<string>()
  private readonly late = new Map<string, Promise<void>>()
  private readonly allowed = new Map<string, number>()
  override request<T>(
    name: string,
    options: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    if (options.mode !== "shared") return super.request(name, options, use)
    this.asked.push(name)
    const left = this.allowed.get(name) ?? Infinity
    this.allowed.set(name, left - 1)
    if (left <= 0 || this.refused.has(name)) return Promise.reject(noLocks())
    return this.unlessRefused(name, this.said(name, super.request(name, options, use)))
  }
  private async unlessRefused<T>(name: string, answer: Promise<T>): Promise<Awaited<T>> {
    const { promise: refusal, reject } = Promise.withResolvers<never>()
    const question = { name, refuse: () => reject(noLocks()) }
    this.open.add(question)
    try {
      return await Promise.race([answer, refusal])
    } finally {
      this.open.delete(question)
    }
  }
  private async said<T>(name: string, given: Promise<T>): Promise<Awaited<T>> {
    const value = await given
    await this.late.get(name)
    return value
  }
  /** Refuses what is open about these, and whatever is asked later. */
  refuse(...names: readonly string[]): void {
    for (const name of names) this.refused.add(name)
    for (const { name, refuse } of this.open) if (names.includes(name)) refuse()
  }
  answersAgain(name: string): void {
    this.refused.delete(name)
  }
  /** What is open about this name is still answered, and so are so many new questions. */
  willAnswerOnly(name: string, count = 0): void {
    this.allowed.set(name, count)
  }
  howOftenAsked(name: string): number {
    return this.asked.filter((one) => one === name).length
  }
  /** The page hears that this one was free once the function that this answers is called. */
  willSayLate(name: string): () => void {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.late.set(name, promise)
    return resolve
  }
}

const inRust = test.skipIf(!isInRust())

let locks: AskedLocks
let workers: LingeringWorker[]
let disks: SavingDisk[]
/** What the next Workers do. */
let onSetup: OnSetup
let onDiskSetup: OnSetup
let counted: CountedMemory
/** How many bytes count for the system now. */
let reserved: () => number
/** The same of the buffers of mapped files alone, one number for each. */
let mapped: () => number[]
let system: System
let end = async (): Promise<void> => {}
let restore = (): void => {}
let errors: Mock<typeof console.error>
beforeEach(() => {
  locks = new AskedLocks()
  workers = []
  disks = []
  onSetup = onDiskSetup = OnSetup.Ready
  end = async () => {}
  ;({ counted, reserved, mapped } = countedOn())
  restore = playNoPrograms()
  // There is no database here that would tell when the site is cleared.
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  for (const worker of [...workers, ...disks]) worker.vanish()
  await end()
  errors.mockRestore()
  restore()
})
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** The browser has given each lock that is free now to whoever waits for it, and the page has gone on after that. */
async function heard(): Promise<void> {
  await Bun.sleep(0)
  await answered(locks)
  await Bun.sleep(0)
}
async function allGivenBack(): Promise<void> {
  await heard()
  expect(reserved()).toBe(0)
}
async function isSettled(promise: Promise<unknown> | undefined): Promise<boolean> {
  let is = false
  void promise!.then(() => (is = true))
  await heard()
  return is
}
const finishSave = (): void => setFileState(system.files.w, FileState.CLOSED)
/** The disk has taken all changes, and closes its file once the page has asked for that. */
async function saveAll(stopping: Promise<boolean>): Promise<void> {
  const { w } = system.files
  let isOver = false
  void stopping.then(() => (isOver = true))
  await until(() => isLetGo(w) || isOver)
  expect(isLetGo(w)).toBe(true)
  expect(hasUnsaved(system.files)).toBe(true)
  Atomics.store(w, Head.DIRTY_INODES, END)
  finishSave()
}
const lockOf = (number: number): string => system.remotes.get(number)!.lockName

function countedOn() {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  return {
    counted: new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform)),
    reserved: (): number => ledger.snapshot().reservedBytes,
    mapped: (): number[] => {
      const sizes = ledger.snapshot().holders.map(({ declaredBytes }) => declaredBytes)
      return sizes.filter((size) => size === SIZE)
    },
  }
}
function disk(): Worker {
  const worker = new SavingDisk(onDiskSetup)
  disks.push(worker)
  return worker as unknown as Worker
}
function program(): Worker {
  const worker = new LingeringWorker(onSetup)
  workers.push(worker)
  return worker as unknown as Worker
}
const start = (options: SystemOptions): Promise<System> =>
  System.boot({
    ...chosenCore,
    name: NAME,
    warm: PROGRAM_WORKERS,
    workers: PROGRAM_WORKERS,
    locks,
    counted,
    sources: {
      program,
      lanes: program,
      runner: program,
      disk,
    },
    ...options,
  })
const MOUNTED: SystemOptions = { volume: "one" }
/** Files in memory, and no disk Worker. */
const UNMOUNTED: SystemOptions = {}
const ALONE: SystemOptions = { ...UNMOUNTED, warm: 1 }
async function boot(options = MOUNTED): Promise<void> {
  const booted = await start(options)
  system = booted
  end = async () => {
    finishSave()
    await booted.stop()
  }
}
/** The page has marked and ended this Worker, and looks for its end when the system is given up. Answers what does the last save. */
async function stopWhileKilling(worker: LingeringWorker): Promise<() => Promise<boolean>> {
  const killing = system.kill(SECOND)
  await until(() => worker.isEnded)
  let isOver = false
  const stopping = system.stop().finally(() => (isOver = true))
  // Nobody has seen the Worker go.
  expect((await killing).goneMs).toBe(Infinity)
  expect(isOver).toBe(false)
  return () => {
    finishSave()
    return stopping
  }
}
/** These are gone, and the page has heard of that. */
async function gone(...names: readonly string[]): Promise<void> {
  for (const worker of workers) if (names.includes(worker.lockName)) worker.vanish()
  if (names.includes(lifeLock(NAME))) for (const worker of disks) worker.vanish()
  await heard()
  for (const name of names) expect(locks.held.has(name)).toBe(false)
}
const othersGone = (): Promise<void> => gone(lockOf(HOME), lifeLock(NAME))

test("a system that ends before one of its Workers is gone counts its memory until that Worker's lock is free, and doesn't wait for it", async () => {
  await boot()
  const name = lockOf(SECOND)
  const before = reserved()
  expect(before).toBeGreaterThan(0)
  const save = await stopWhileKilling(workers[SECOND]!)
  await save()
  expect(locks.held.has(name)).toBe(true)
  await othersGone()
  expect(reserved()).toBe(before)
  workers[SECOND]!.vanish()
  await allGivenBack()
})

test("the Worker goes while the last save is still under way: nothing is given back before the end, and all of it then", async () => {
  await boot()
  const before = reserved()
  const save = await stopWhileKilling(workers[SECOND]!)
  workers[SECOND]!.vanish()
  await heard()
  expect(reserved()).toBe(before)
  await save()
  await othersGone()
  await allGivenBack()
})

test("a replacement counts by its own lock, and the page doesn't ask again for the Worker before it", async () => {
  await boot()
  const old = lockOf(SECOND)
  const killing = system.kill(SECOND)
  workers[SECOND]!.vanish()
  expect((await killing).goneMs).toBeLessThan(Infinity)
  await system.start(SECOND)
  const name = lockOf(SECOND)
  expect(name).not.toBe(old)
  expect(locks.held.has(name)).toBe(true)
  const before = reserved()
  const replacement = workers[PROGRAM_WORKERS]!
  const save = await stopWhileKilling(replacement)
  locks.asked.length = 0
  await save()
  expect(locks.asked).not.toContain(old)
  await othersGone()
  expect(reserved()).toBe(before)
  replacement.vanish()
  await allGivenBack()
})

test("a browser that no longer says whether the Worker is gone has proven nothing: its memory counts for good, and nobody else hears of it", async () => {
  await boot()
  const before = reserved()
  const name = lockOf(SECOND)
  const uncaught = await uncaughtIn(async () => {
    const save = await stopWhileKilling(workers[SECOND]!)
    locks.refuse(name)
    await save()
    await othersGone()
    expect(reserved()).toBe(before)
    workers[SECOND]!.vanish()
  })
  expect(uncaught).toEqual([])
  expect(reserved()).toBe(before)
})

/** A program maps a page of a file, and each Worker of the system has the buffer for it. */
async function mapFile(): Promise<void> {
  const { world, system: program } = besideOf(system.kernel)
  const { core } = world.kernel
  if (!(core instanceof RustCore)) throw new Error("only the core in Rust maps files")
  const { slot } = program.task
  core.setMemoryPages(giveMemory(world.kernel, slot, PAGES, PAGES), PAGES)
  const access = Access.Read | Access.Write
  const fd = program.open("/mapped", { how: Open.CREAT, access })
  const { part } = beginPart(core, slot, fd)
  expect(await system.buffers!.request(part)).toBe(0)
}

inRust.each([{ how: "comes late" }, { how: "is refused", isRefused: true }])(
  "the buffer of a mapped file counts as long as the tables where the proof that a Worker has gone $how",
  async ({ isRefused = false }) => {
    await boot()
    const tables = reserved()
    expect(mapped()).toEqual([])
    await mapFile()
    expect(mapped()).toEqual([SIZE])
    expect(reserved()).toBe(tables + SIZE)
    const name = lockOf(SECOND)
    const save = await stopWhileKilling(workers[SECOND]!)
    if (isRefused) locks.refuse(name)
    await save()
    await othersGone()
    expect(mapped()).toEqual([SIZE])
    expect(reserved()).toBe(tables + SIZE)
    workers[SECOND]!.vanish()
    await heard()
    expect(mapped()).toEqual(isRefused ? [SIZE] : [])
    expect(reserved()).toBe(isRefused ? tables + SIZE : 0)
  },
)

test.each([
  { when: "is still under way at the end" },
  { when: "was refused, and the next one is answered", isRefusedFirst: true },
  { when: "is refused only after the end, and the next one is answered", isRefusedLate: true },
])("one proof is enough where the wait for a Worker $when", async (row) => {
  const { isRefusedFirst = false, isRefusedLate = false } = row
  await boot()
  const name = lockOf(SECOND)
  const before = reserved()
  const save = await stopWhileKilling(workers[SECOND]!)
  if (isRefusedFirst) locks.refuse(name)
  await heard()
  if (isRefusedFirst) locks.answersAgain(name)
  else locks.willAnswerOnly(name)
  await save()
  await othersGone()
  if (isRefusedLate) {
    locks.refuse(name)
    locks.answersAgain(name)
    locks.willAnswerOnly(name, 1)
    await heard()
  }
  expect(reserved()).toBe(before)
  workers[SECOND]!.vanish()
  await allGivenBack()
})

test("a silent Worker takes its lock just after the page has found it free: the memory counts until it has gone", async () => {
  await boot(ALONE)
  onSetup = OnSetup.Late
  void system.start(SECOND)
  const late = workers[SECOND]!
  expect(late.lockName).not.toBe("")
  const before = reserved()
  const say = locks.willSayLate(late.lockName)
  // Somebody has the kernel's lock, so the page can't end the Worker yet.
  const holder = new LockKeeper(system, LANES)
  holder.take()
  const killing = system.kill(SECOND)
  await heard()
  expect(late.isEnded).toBe(false)
  late.takeLock()
  await until(() => locks.held.has(late.lockName))
  holder.drop()
  await system.stop()
  await gone(lockOf(HOME))
  say()
  await killing
  await heard()
  expect(late.isEnded).toBe(true)
  expect(reserved()).toBe(before)
  late.vanish()
  await allGivenBack()
})

test("the page looks for the end of a silent Worker only once it was told to end, however early the system is over", async () => {
  const holders = new TableHolders(locks)
  const late = new LingeringWorker(OnSetup.Late)
  late.lockName = "late"
  holders.add(late.lockName)
  let areGone: boolean | undefined
  const looking = holders.allGone().then((answer) => (areGone = answer))
  await heard()
  late.takeLock()
  await until(() => locks.held.has(late.lockName))
  holders.ended(late.lockName)
  await heard()
  expect(areGone).toBeUndefined()
  late.vanish()
  expect(await looking).toBe(true)
})

test("the page keeps nothing of a Worker that has ended by itself once it has ended that Worker too", async () => {
  const holders = new TableHolders(locks)
  const { signal } = new AbortController()
  const gone = new LingeringWorker(OnSetup.Late)
  gone.lockName = "gone"
  gone.takeLock()
  await until(() => locks.held.has(gone.lockName))
  holders.add(gone.lockName)
  holders.joined(gone.lockName)
  const watching = holders.whenGone(gone.lockName, signal)
  gone.vanish()
  await watching
  holders.ended(gone.lockName)
  await Promise.all([holders.whenGone(gone.lockName, signal), holders.allGone()])
  expect(locks.howOftenAsked(gone.lockName)).toBe(1)
  // Whoever asks about it later is told by the browser, and no longer from a note about this Worker.
  await holders.whenGone(gone.lockName, signal)
  expect(locks.howOftenAsked(gone.lockName)).toBe(2)
})

test("the first one to hear that a Worker has ended by itself ends the system: the page has its proof, and needs no other answer", async () => {
  const told: string[] = []
  await boot({
    ...UNMOUNTED,
    warm: 1,
    workers: 1,
    onError(error) {
      told.push(String(error))
      locks.willAnswerOnly(lockOf(HOME))
      void system.stop()
    },
  })
  expect(reserved()).toBeGreaterThan(0)
  workers[HOME]!.vanish()
  await until(() => told.length > 0)
  await system.stop()
  await heard()
  expect(told).toEqual([expect.stringContaining("has ended by itself")])
  expect(reserved()).toBe(0)
})

/** What the browser says about the lock of a stuck Worker from the end on. */
const Answer = { NoNew: "refuses each new question", Never: "never answers" } as const
/**
 * Nothing proves that a Worker is gone while the browser says nothing. If it has the kernel's lock then, it may be in the middle of a
 * change, so nothing can be saved.
 */
test.each([
  { has: "the kernel's lock", answer: Answer.NoNew, isSaved: true },
  { has: "the kernel's lock", answer: Answer.Never, isSaved: false },
  { has: "nothing", answer: Answer.NoNew, isSaved: true },
  { has: "nothing", answer: Answer.Never, isSaved: true },
])(
  "a system ends beside a stuck Worker that has $has, and the browser $answer about it: the changes are saved is $isSaved",
  async ({ has, answer, isSaved }) => {
    await boot()
    // The played disk mounts files that need no save.
    Atomics.store(system.files.w, Head.DURABLE, Durable.DISK)
    besideOf(system).root.put("/changed", new Uint8Array(BYTES))
    const stuck = workers[SECOND]!
    const before = reserved()
    if (has !== "nothing") new LockKeeper(system, SECOND).take()
    const isAnswered = answer === Answer.NoNew
    const killing = system.kill(SECOND)
    // What was asked before is still answered.
    if (isAnswered) locks.willAnswerOnly(stuck.lockName)
    const say = isAnswered ? () => {} : locks.willSayLate(stuck.lockName)
    const stopping = system.stop()
    await until(() => stuck.isEnded)
    stuck.vanish()
    if (isSaved) await saveAll(stopping)
    expect(await stopping).toBe(isSaved)
    expect(system.isCutShort).toBe(!isSaved)
    expect(hasUnsaved(system.files)).toBe(!isSaved)
    // Only proof takes the kernel's lock from a Worker. A system that is over uses no number again, so nobody waits for that.
    expect(holderOf(system)).toBe(isSaved ? 0 : SECOND + 1)
    expect(await isSettled(killing)).toBe(true)
    await othersGone()
    if (!isAnswered) expect(reserved()).toBe(before)
    say()
    await allGivenBack()
  },
)

test("a silent Worker whose start goes on during the last save is not welcomed any more, and one answer is enough for its end", async () => {
  await boot({ ...MOUNTED, warm: 1 })
  onSetup = OnSetup.Silent
  const starting = system.start(SECOND)
  const silent = workers[SECOND]!
  const before = reserved()
  const stopping = system.stop()
  await starting
  await heard()
  expect(silent.isEnded).toBe(true)
  expect(system.remotes.get(SECOND)!.works).toBe(false)
  locks.willAnswerOnly(silent.lockName)
  await until(() => isLetGo(system.files.w))
  finishSave()
  await stopping
  await othersGone()
  expect(reserved()).toBe(before)
  silent.vanish()
  await allGivenBack()
})

test("the end of a Worker that is still silent needs one answer when nobody marks it, and its number is free then", async () => {
  await boot(ALONE)
  onSetup = OnSetup.Silent
  const starting = system.start(SECOND)
  const silent = workers[SECOND]!
  locks.willAnswerOnly(silent.lockName, 1)
  const killing = system.kill(SECOND, false)
  expect(silent.isEnded).toBe(true)
  silent.vanish()
  expect((await killing).goneMs).toBeLessThan(Infinity)
  await starting
  expect(locks.howOftenAsked(silent.lockName)).toBe(1)
  onSetup = OnSetup.Ready
  await system.start(SECOND)
  expect(system.remotes.get(SECOND)!.works).toBe(true)
})

/** The page ends the second Worker by itself, because it has had nothing to do for long. */
function rest(): void {
  workerOf(system, SECOND).begin()
  expect(system.kernel.spareWorkers).toBe(1)
}
/** The page ends the Worker for lanes, because a program there doesn't end. */
function deafen(): void {
  let now = performance.now()
  const clock = spyOn(performance, "now").mockImplementation(() => (now += SECOND_MS))
  spyOn(system.kernel, "dyingIn").mockReturnValue(1)
  const { terminate } = LingeringWorker.prototype
  spyOn(workers.at(-1)!, "terminate").mockImplementation(function (this: LingeringWorker) {
    clock.mockRestore()
    terminate.call(this)
  })
}
test.each([
  { who: "a call", prepare: async () => {}, begin: () => void system.kill(SECOND) },
  { who: "the rest of a Worker", prepare: async () => {}, begin: rest },
  {
    who: "a deaf Worker for lanes",
    prepare: async () => void (await system.openLanes()),
    begin: deafen,
  },
])(
  "a refusal in the middle of the last wait stays unheard, and the memory counts for good: $who has begun it",
  async ({ prepare, begin }) => {
    await boot({ ...MOUNTED, restMs: 0 })
    await prepare()
    const target = begin === deafen ? workers.at(-1)! : workers[SECOND]!
    const { lockName } = target
    const before = reserved()
    const uncaught = await uncaughtIn(async () => {
      begin()
      await until(() => {
        // The page looks at its Workers at once instead of after its pause.
        Atomics.notify(system.kernel.words, G.Demand)
        return target.isEnded
      })
      const stopping = system.stop()
      // The page still waits for its next look.
      locks.refuse(lockName)
      await heard()
      finishSave()
      await stopping
      await gone(...workers.map((worker) => worker.lockName).filter((name) => name !== lockName))
      await gone(lifeLock(NAME))
    })
    expect(uncaught).toEqual([])
    expect(errors.mock.calls.flat().join()).not.toContain("SecurityError")
    expect(locks.howOftenAsked(lockName)).toBeGreaterThan(1)
    target.vanish()
    await heard()
    expect(reserved()).toBe(before)
  },
)

test("a disk that may be there without an answer keeps the memory counted for good, and nobody else hears of the refusal", async () => {
  await boot()
  const before = reserved()
  const names = [HOME, SECOND].map(lockOf)
  const uncaught = await uncaughtIn(async () => {
    const waits = spyOn(Atomics, "waitAsync")
    const looks = (): number => waits.mock.calls.filter(([, at]) => at === Head.FILE_STATE).length
    const stopping = system.stop()
    await until(() => looks() > 0)
    locks.refuse(lifeLock(NAME))
    await heard()
    const before = looks()
    // The page looks at its disk once more, and goes on waiting: for all that it knows the disk still saves.
    Atomics.notify(system.files.w, Head.FILE_STATE)
    await until(() => looks() > before || disks[0]!.isEnded)
    waits.mockRestore()
    expect(disks[0]!.isEnded).toBe(false)
    finishSave()
    await stopping
    await gone(...names)
  })
  expect(uncaught).toEqual([])
  disks[0]!.vanish()
  await heard()
  expect(reserved()).toBe(before)
})

/** Ends the second Worker with proof, and starts another one under its number. */
async function replaceSecond(): Promise<void> {
  const killing = system.kill(SECOND)
  workers[SECOND]!.vanish()
  await killing
  await system.start(SECOND)
}
const CASES = [
  { which: "an ordinary Worker", prepare: async () => {} },
  { which: "a replacement", prepare: replaceSecond },
  { which: "the Worker for lanes", prepare: async () => void (await system.openLanes()) },
]
test.each(
  CASES.flatMap((one) => [
    { ...one, isRefused: false, until: "until its lock is free" },
    { ...one, isRefused: true, until: "for good when the browser refuses to say that" },
  ]),
)("without a volume $which keeps the memory counted $until", async ({ prepare, isRefused }) => {
  await boot(UNMOUNTED)
  await prepare()
  const last = workers.at(-1)!
  const before = reserved()
  if (isRefused) locks.refuse(last.lockName)
  await system.stop()
  await gone(...workers.slice(0, -1).map(({ lockName }) => lockName))
  expect(reserved()).toBe(before)
  last.vanish()
  if (!isRefused) return allGivenBack()
  await heard()
  expect(reserved()).toBe(before)
})

test("without a volume the page needs no answer about a disk that never was: all is given back once each Worker has gone", async () => {
  await boot(ALONE)
  const killing = system.kill(HOME)
  workers[HOME]!.vanish()
  await killing
  locks.refuse(lifeLock(NAME))
  await system.stop()
  await allGivenBack()
})

/** The shared pages run low, so the page starts a disk Worker for its files in memory. */
async function startKeeper({ files: { w } } = system): Promise<void> {
  const before = disks.length
  Atomics.add(w, Head.SYNC_WANT, 1)
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
  await until(() => disks.length > before)
  await heard()
}
test.each([
  { which: "that is there", onSetup: OnSetup.Ready, isKept: true },
  { which: "that still starts", onSetup: OnSetup.Silent, isKept: true },
  { which: "that never got the tables", onSetup: OnSetup.Throw, isKept: false },
])(
  "a disk Worker for files in memory $which, and no answer about it: the memory counts for good is $isKept",
  async ({ onSetup: does, isKept }) => {
    await boot(UNMOUNTED)
    onDiskSetup = does
    await startKeeper()
    const before = reserved()
    expect(before).toBeGreaterThan(0)
    const names = [HOME, SECOND].map(lockOf)
    // The wait that began with the Worker goes on, and that one will be answered.
    if (does !== OnSetup.Ready) locks.refuse(lifeLock(NAME))
    await system.stop()
    await gone(...names)
    if (!isKept) return allGivenBack()
    expect(reserved()).toBe(before)
    disks[0]!.vanish()
    if (does === OnSetup.Ready) return allGivenBack()
    await heard()
    expect(reserved()).toBe(before)
  },
)

test("a disk Worker with other locks, and no answer about the page's own: the end waits for neither, and all is given back", async () => {
  await boot(UNMOUNTED)
  await keeperFindsOtherLocks(system)
  const names = [HOME, SECOND].map(lockOf)
  await system.stop()
  expect(await isSettled(system.diskLost)).toBe(true)
  await gone(...names)
  await allGivenBack()
})

test("a start whose Worker has other locks ends with the system, and says nothing", async () => {
  await boot(ALONE)
  onSetup = OnSetup.Late
  const starting = system.start(SECOND)
  await findsOtherLocks(workers[SECOND]!, NAME)
  const uncaught = await uncaughtIn(async () => {
    await system.stop()
    expect(await isSettled(starting)).toBe(true)
  })
  expect(uncaught).toEqual([])
  await gone(workers[HOME]!.lockName)
  await allGivenBack()
})

test("the browser ends a disk Worker for files in memory before that is done with them: the page has its proof, and needs no other answer", async () => {
  await boot(UNMOUNTED)
  onDiskSetup = OnSetup.Mounting
  await startKeeper()
  locks.willAnswerOnly(lifeLock(NAME))
  const names = [HOME, SECOND].map(lockOf)
  disks[0]!.vanish()
  await heard()
  await system.stop()
  await gone(...names)
  await allGivenBack()
})

test("a system that is over hears nothing of what the next one reserves, however long its Workers stay", async () => {
  const platform = declareSharedMemoryPlatform({
    kind: "bounded",
    budgetBytes: bytes(2 ** 30),
    counts: { fixedBuffer: true, sharedMemory: true, privateMemory: false },
  })
  const ledger = new SharedMemoryLedger(platform)
  counted = new CountedMemory(ledger.openRuntime(platform))
  await boot(UNMOUNTED)
  const { kernel } = system
  const next = ledger.openRuntime(platform)
  const reserve = (): void =>
    void next.reserveBuffers([{ kind: "fixed-buffer", length: bytes(PAGE_BYTES) }])
  const left = kernel.memoryLeft(0)
  reserve()
  expect(kernel.memoryLeft(0)).toBe(left - 1)
  await system.stop()
  expect(locks.held.has(lockOf(HOME))).toBe(true)
  reserve()
  expect(kernel.memoryLeft(0)).toBe(left - 1)
})

/** Boots a system, and gives it up while the browser has not answered about its Workers. Answers what is left of the system. */
async function abandoned(
  options: SystemOptions,
  prepare: (left: System) => Promise<void>,
): Promise<WeakRef<System>> {
  const left = await start(options)
  await prepare(left)
  const { w } = left.files
  const stopping = left.stop()
  // A file that closes before the page has asked for that is one that comes back.
  if (options.volume) await until(() => isLetGo(w))
  setFileState(w, FileState.CLOSED)
  await stopping
  // Whoever waits for this goes on too.
  expect(await isSettled(left.diskLost)).toBe(true)
  return new WeakRef(left)
}
async function killSecond(left: System): Promise<void> {
  void left.kill(SECOND)
  await until(() => workers.at(-1)!.isEnded)
}
/** Somebody has the kernel's lock until the page has given up on it, so it only waits for the browser's proof. */
async function killInVain(left: System): Promise<void> {
  const holder = new LockKeeper(left, LANES)
  holder.take()
  void left.kill(SECOND)
  await heard()
  expect(workers.at(-1)!.isEnded).toBe(false)
  void left.stop()
  await until(() => workers.at(-1)!.isEnded)
  holder.drop()
}
/** The disk Worker for files in memory says that it is over, and its lock never comes free. */
async function loseKeeper(left: System): Promise<void> {
  await startKeeper(left)
  const trouble = { message: "no memory left", errno: Errno.EIO }
  disks.at(-1)!.onmessage!({ data: { trouble } })
  await heard()
}
/** A Worker finds the page's lock free, and the browser never says whether the page had lost it. */
async function findsOtherLocks(worker: LingeringWorker | SavingDisk, page: string): Promise<void> {
  locks.willSayLate(page)
  worker.onmessage!({ data: { otherLocks: true } })
  await until(() => locks.asked.includes(page))
}
async function keeperFindsOtherLocks(left: System): Promise<void> {
  onDiskSetup = OnSetup.Late
  await startKeeper(left)
  onDiskSetup = OnSetup.Ready
  const disk = disks.at(-1)!
  await findsOtherLocks(disk, disk.systemName)
}
async function secondFindsOtherLocks(left: System): Promise<void> {
  onSetup = OnSetup.Late
  void left.start(SECOND)
  onSetup = OnSetup.Ready
  const { lockName } = workers.at(-1)!
  await findsOtherLocks(workers.at(-1)!, lockName.slice(0, lockName.lastIndexOf(`-${SECOND}-`)))
}
const LEFT = [
  { what: "a disk Worker with other locks", options: UNMOUNTED, prepare: keeperFindsOtherLocks },
  { what: "a new Worker with other locks", options: ALONE, prepare: secondFindsOtherLocks },
  { what: "a Worker that it was ending", options: UNMOUNTED, prepare: killSecond },
  { what: "a Worker that it could not mark", options: UNMOUNTED, prepare: killInVain },
  { what: "a disk Worker that has failed", options: UNMOUNTED, prepare: loseKeeper },
  { what: "the disk Worker of its volume", options: MOUNTED, prepare: async () => {} },
]
test.each(
  LEFT.flatMap((one) => [
    { ...one, which: "counts its memory", isCounted: true },
    { ...one, which: "counts nothing", isCounted: false },
  ]),
)(
  "a system that $which goes, also when $what never does",
  async ({ isCounted, options, prepare }) => {
    const systems: WeakRef<System>[] = []
    for (let i = 0; i < ABANDONED; i++) {
      ;({ counted, reserved } = countedOn())
      // The Workers of the one before still have their locks.
      const own = { ...options, name: `${NAME}-${i}`, counted: isCounted ? counted : undefined }
      systems.push(await abandoned(own, prepare))
    }
    // The browser lets go of what an ended Worker would have told.
    for (const worker of workers) worker.onmessage = worker.onerror = null
    for (const worker of disks) worker.onmessage = worker.onerror = null
    const isLeft = (): number => systems.filter((one) => one.deref()).length
    for (let i = 0; i < COLLECTIONS && isLeft() > STRAY; i++) {
      await Bun.sleep(PAUSE_MS)
      Bun.gc(true)
    }
    expect(isLeft()).toBeLessThanOrEqual(STRAY)
  },
)

test("a Worker for lanes counts as one that has the memory once it was sent, and not when that failed", async () => {
  await boot(UNMOUNTED)
  const sent = spyOn(counted, "sentToWorker")
  onSetup = OnSetup.Throw
  await expect(system.openLanes()).rejects.toThrow(NO_MEMORY)
  expect(sent).not.toHaveBeenCalled()
  onSetup = OnSetup.Silent
  const opening = system.openLanes()
  await until(() => system.remotes.has(LANES) && workers.at(-1)!.lockName !== "")
  // It has said nothing yet, and may have the memory.
  expect(sent).toHaveBeenCalledTimes(1)
  workers.at(-1)!.onmessage!({ data: { ready: true } })
  await opening
})

test("a start that can't send the tables to its first Worker gives them back, also when the browser refuses all proof", async () => {
  onSetup = OnSetup.Throw
  locks.refuse(lifeLock(NAME), `${NAME}-${HOME}-1`)
  await expect(start(UNMOUNTED)).rejects.toThrow(NO_MEMORY)
  await allGivenBack()
})

// In TypeScript nothing counts for a disk Worker before its system is there.
inRust(
  "a start that is given up while its volume's disk Worker is silent keeps the memory counted until that one has let go",
  async () => {
    onDiskSetup = OnSetup.Silent
    locks.refuse(lifeLock(NAME))
    const stop = new AbortController()
    const starting = start({ ...MOUNTED, signal: stop.signal }).catch(String)
    await until(() => locks.held.has(lifeLock(NAME)))
    const before = reserved()
    stop.abort("not now")
    expect(await starting).toBe("not now")
    await heard()
    expect(reserved()).toBe(before)
    disks[0]!.onmessage!({ data: { dropped: true } })
    await allGivenBack()
  },
)

test.each([
  { which: "never had the tables gives them back", isPrepared: false },
  { which: "was prepared with the tables keeps them counted", isPrepared: true },
])(
  "a volume's disk Worker that can't be sent anything, and no answer about it: one that $which",
  async ({ isPrepared }) => {
    onDiskSetup = OnSetup.Throw
    locks.refuse(lifeLock(NAME))
    const makeWorker = (source: WorkerSource): Worker => {
      const worker = createModuleWorker(source)
      if (isPrepared && source === disk) counted.sentToDisk(worker)
      return worker
    }
    await expect(start({ ...MOUNTED, makeWorker })).rejects.toThrow(NO_MEMORY)
    expect(disks[0]!.isEnded).toBe(true)
    if (!isPrepared) return allGivenBack()
    await heard()
    expect(reserved()).toBeGreaterThan(0)
  },
)

test.each([
  { isRefused: false, until: "until its lock is free" },
  { isRefused: true, until: "for good when the browser refuses to say that" },
])(
  "a start that is given up while its first Worker is silent keeps the memory counted $until",
  async ({ isRefused }) => {
    onSetup = OnSetup.Silent
    const stop = new AbortController()
    const starting = start({ signal: stop.signal }).catch(String)
    await until(() => workers.length > 0 && workers[HOME]!.lockName !== "")
    const [first] = workers
    const before = reserved()
    expect(before).toBeGreaterThan(0)
    if (isRefused) locks.refuse(first!.lockName)
    stop.abort("not now")
    expect(await starting).toBe("not now")
    await heard()
    expect(reserved()).toBe(before)
    first!.vanish()
    if (!isRefused) return allGivenBack()
    await heard()
    expect(reserved()).toBe(before)
  },
)

test.each([
  { who: "nobody else", isShared: false, left: 0 },
  { who: "a Worker", isShared: true, left: BYTES },
])(
  "a disk answers after the end that it has let go before it took over, and $who had the memory too: $left bytes stay",
  ({ isShared, left }) => {
    const disk = new PlayedWorker()
    const worker = disk as unknown as Worker
    counted.make(BYTES)
    counted.sentToDisk(worker)
    counted.endDisk(worker)
    if (isShared) counted.sentToWorker()
    counted.end(false)
    expect(reserved()).toBe(BYTES)
    disk.onmessage!({ data: { dropped: true } })
    expect(reserved()).toBe(left)
  },
)
