/**
 * The end of a system beside a Worker that is being ended, while the disk still has its last save to do. The shared memory counts until
 * the browser says that this Worker is gone. The tables are real, and the Workers and the browser's locks are played.
 */
import { afterAll, afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import { System } from "../../../kernel/page/system.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { setFileState } from "../../../store/disk/disk-hold.ts"
import { whenReleased } from "../../../store/disk/web-locks.ts"
import { Durable, FileState, formatFiles, HOME } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { uncaughtIn } from "./broken-note.ts"
import { PlayedLocks, PlayedWorker, playNoPrograms } from "./played.ts"
import { chosenCore } from "./systems.ts"

await chooseForFile(afterAll)

const SECOND = 1
const PROGRAM_WORKERS = 2
const NAME = "exit-proof"
/** So long nothing happens by itself. */
const QUIET_MS = 20

/** Says at once that it can take programs. The browser frees its Web Lock only when the test says so, however long ago it was ended. */
class LingeringWorker extends PlayedWorker {
  override postMessage(message?: unknown): void {
    super.postMessage(message)
    if (hasKey(message, "setup")) this.onmessage!({ data: { ready: true } })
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

/** Keeps the names that the page waits for, and can refuse to say when one of them is free. */
class AskedLocks extends PlayedLocks {
  readonly asked: string[] = []
  private refused: string | undefined
  private readonly refusal = Promise.withResolvers<never>()
  override request<T>(
    name: string,
    options: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const answer = super.request(name, options, use)
    if (options.mode !== "shared") return answer
    this.asked.push(name)
    if (name !== this.refused) return answer
    return new Promise((resolve, reject) => {
      answer.then(resolve, reject)
      this.refusal.promise.catch(reject)
    })
  }
  /** Whoever asks for this one from now on hears of the refusal once the function that this answers is called. */
  willRefuse(name: string): () => void {
    this.refused = name
    return () => this.refusal.reject(new DOMException("no locks any more", "SecurityError"))
  }
}

let locks: AskedLocks
let workers: LingeringWorker[]
let system: System
let restore = (): void => {}
let errors: Mock<typeof console.error>
beforeEach(() => {
  locks = new AskedLocks()
  workers = []
  restore = playNoPrograms()
  // There is no database here that would tell when the site is cleared.
  errors = spyOn(console, "error").mockImplementation(() => {})
})
afterEach(async () => {
  for (const worker of workers) worker.vanish()
  finishSave()
  await system.stop()
  errors.mockRestore()
  restore()
})
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
const finishSave = (): void => setFileState(system.files.w, FileState.CLOSED)
const lockOf = (number: number): string => system.remotes.get(number)!.lockName

/** Answers how many bytes count for the system now. */
async function boot(): Promise<() => number> {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  const program = (): Worker => {
    const worker = new LingeringWorker()
    workers.push(worker)
    return worker as unknown as Worker
  }
  system = await System.boot({
    ...chosenCore,
    name: NAME,
    volume: "one",
    warm: PROGRAM_WORKERS,
    workers: PROGRAM_WORKERS,
    locks,
    counted: new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform)),
    sources: { program, disk: () => new SavingDisk() as unknown as Worker },
  })
  return () => ledger.snapshot().reservedBytes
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
/** All others are gone, and the page has heard of that. */
async function othersGone(): Promise<void> {
  workers[HOME]!.vanish()
  for (const name of [lockOf(HOME), lifeLock(NAME)]) await whenReleased(locks, name)
  await Bun.sleep(QUIET_MS)
}

test("a system that ends before one of its Workers is gone counts its memory until that Worker's lock is free, and doesn't wait for it", async () => {
  const reserved = await boot()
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
  const reserved = await boot()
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
  const reserved = await boot()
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

// The tables in TypeScript go back also when a lock can't be asked for, see `CountedMemory.end`.
test.skipIf(!isInRust())(
  "a browser that no longer says whether the Worker is gone has proven nothing: its memory counts for good, and nobody else hears of it",
  async () => {
    const reserved = await boot()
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
  },
)
