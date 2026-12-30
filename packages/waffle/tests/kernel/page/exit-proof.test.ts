/**
 * The end of a system beside a Worker that may still be there, also while the disk has its last save to do. The shared memory counts
 * until the browser says that this Worker is gone. The tables are real, and the Workers and the browser's locks are played.
 */
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import type { WorkerSetup } from "../../../kernel/worker/join.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { setFileState } from "../../../store/disk/disk-hold.ts"
import { whenReleased } from "../../../store/disk/web-locks.ts"
import { Durable, FileState, formatFiles, HOME, LANES } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { uncaughtIn } from "./broken-note.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { chosenCore } from "./systems.ts"

await chooseForFile(afterAll)

const SECOND = 1
const BYTES = 4096
const PROGRAM_WORKERS = 2
const NAME = "exit-proof"
/** So long nothing happens by itself. */
const QUIET_MS = 20

/** What a Worker does with the tables that the page sends it. */
const OnSetup = {
  Ready: "says that it can take programs",
  Silent: "says nothing",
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
    super.postMessage(message)
    if (this.onSetup === OnSetup.Ready) this.onmessage!({ data: { ready: true } })
  }
  override terminate(): void {
    this.isEnded = true
  }
}
/** Mounts an empty volume. The test does its last save. */
class SavingDisk extends PlayedWorker {
  private setup: DiskSetup | undefined
  override postMessage(message?: unknown): void {
    if (hasKey(message, "goAhead")) return this.mount()
    this.setup = message as DiskSetup
    super.postMessage({ setup: { lockName: lifeLock(this.setup.life) } })
    this.onmessage!({ data: { here: true } })
  }
  private mount(): void {
    const { memory, at } = this.setup!
    formatFiles(memory, at, Durable.NO)
    this.onmessage!({ data: { ready: 1, lostSince: undefined } })
  }
}
const hasKey = (message: unknown, key: string): boolean =>
  typeof message === "object" && message !== null && key in message

/** Keeps the names that the page waits for, and can refuse to say when some of them are free. */
class AskedLocks extends PlayedLocks {
  readonly asked: string[] = []
  private readonly refused = new Set<string>()
  private readonly refusal = Promise.withResolvers<never>()
  override request<T>(
    name: string,
    options: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const answer = super.request(name, options, use)
    if (options.mode !== "shared") return answer
    this.asked.push(name)
    if (!this.refused.has(name)) return answer
    return new Promise((resolve, reject) => {
      answer.then(resolve, reject)
      this.refusal.promise.catch(reject)
    })
  }
  /** Whoever asks for these from now on hears of the refusal once the function that this answers is called. */
  willRefuse(...names: readonly string[]): () => void {
    for (const name of names) this.refused.add(name)
    // Perhaps nobody asks until then.
    this.refusal.promise.catch(() => {})
    return () => this.refusal.reject(new DOMException("no locks any more", "SecurityError"))
  }
}

let locks: AskedLocks
let workers: LingeringWorker[]
/** What the next Workers do. */
let onSetup: OnSetup
let counted: CountedMemory
/** How many bytes count for the system now. */
let reserved: () => number
let system: System
let end = async (): Promise<void> => {}
let restore = (): void => {}
let errors: Mock<typeof console.error>
beforeEach(() => {
  locks = new AskedLocks()
  workers = []
  onSetup = OnSetup.Ready
  end = async () => {}
  ;({ counted, reserved } = countedOn())
  restore = playNoPrograms()
  // There is no database here that would tell when the site is cleared.
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  for (const worker of workers) worker.vanish()
  await end()
  errors.mockRestore()
  restore()
})
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
const finishSave = (): void => setFileState(system.files.w, FileState.CLOSED)
const lockOf = (number: number): string => system.remotes.get(number)!.lockName

function countedOn() {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  return {
    counted: new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform)),
    reserved: (): number => ledger.snapshot().reservedBytes,
  }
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
      disk: () => new SavingDisk() as unknown as Worker,
    },
    ...options,
  })
const MOUNTED: SystemOptions = { volume: "one" }
/** Files in memory, and no disk Worker. */
const UNMOUNTED: SystemOptions = {}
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
  for (const name of names) await whenReleased(locks, name)
  await Bun.sleep(QUIET_MS)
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
  await until(() => reserved() === 0)
})

test("the Worker goes while the last save is still under way: nothing is given back before the end, and all of it then", async () => {
  await boot()
  const name = lockOf(SECOND)
  const before = reserved()
  const save = await stopWhileKilling(workers[SECOND]!)
  workers[SECOND]!.vanish()
  await whenReleased(locks, name)
  await Bun.sleep(QUIET_MS)
  expect(reserved()).toBe(before)
  await save()
  await othersGone()
  await until(() => reserved() === 0)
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
  const before = reserved()
  const replacement = workers[PROGRAM_WORKERS]!
  const save = await stopWhileKilling(replacement)
  locks.asked.length = 0
  await save()
  expect(locks.asked).toContain(name)
  expect(locks.asked).not.toContain(old)
  await othersGone()
  expect(reserved()).toBe(before)
  replacement.vanish()
  await until(() => reserved() === 0)
})

test("a browser that no longer says whether the Worker is gone has proven nothing: its memory counts for good, and nobody else hears of it", async () => {
  await boot()
  const before = reserved()
  const refuse = locks.willRefuse(lockOf(SECOND))
  const uncaught = await uncaughtIn(async () => {
    const save = await stopWhileKilling(workers[SECOND]!)
    refuse()
    await save()
    await othersGone()
    expect(reserved()).toBe(before)
    workers[SECOND]!.vanish()
  })
  expect(uncaught).toEqual([])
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
  if (isRefused) locks.willRefuse(last.lockName)()
  await system.stop()
  await gone(...workers.slice(0, -1).map(({ lockName }) => lockName))
  expect(reserved()).toBe(before)
  last.vanish()
  if (!isRefused) return until(() => reserved() === 0)
  await Bun.sleep(QUIET_MS)
  expect(reserved()).toBe(before)
})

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
  locks.willRefuse(lifeLock(NAME), `${NAME}-${HOME}-1`)()
  await expect(start(UNMOUNTED)).rejects.toThrow(NO_MEMORY)
  expect(locks.asked).toContain(lifeLock(NAME))
  await until(() => reserved() === 0)
})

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
    if (isRefused) locks.willRefuse(first!.lockName)()
    stop.abort("not now")
    expect(await starting).toBe("not now")
    await Bun.sleep(QUIET_MS)
    expect(reserved()).toBe(before)
    first!.vanish()
    if (!isRefused) return until(() => reserved() === 0)
    await Bun.sleep(QUIET_MS)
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
