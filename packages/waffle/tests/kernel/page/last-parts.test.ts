/**
 * The last save beside a Worker that ends while it writes into the buffer of a mapped file. It has that for itself then, without the
 * kernel's lock, and only the browser's word that it is gone sets the file free. The tables and the mapping are real, and the Workers, the
 * disk and the browser's locks are played.
 */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { PartState } from "../../../kernel/shared-memory/calls.ts"
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import { System, type SystemOptions } from "../../../kernel/page/system.ts"
import { DISK_OWNER, G, HOME } from "../../../kernel/tables/layout.ts"
import { MEMORY_OBJECT_BASE, MemoryPart } from "../../../kernel/tables/regions.ts"
import { isLetGo } from "../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { Durable, END, Head } from "../../../kernel/tables/store.ts"
import { formatFiles } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { chooseForFile } from "../scene.ts"
import {
  AskedLocks,
  change,
  countedOn,
  finishSave,
  heardOn,
  LingeringWorker,
  mapFile,
  OnSetup,
  SavingDisk,
  takesAll,
  until,
} from "./exiting.ts"
import { uncaughtIn } from "./broken-note.ts"
import { PlayedWorker, playNoPrograms } from "./played.ts"
import { chosenCore } from "./systems.ts"

await chooseForFile(afterAll)

const inRust = test.skipIf(!isInRust())
const SECOND = 1
/** No kernel has so many blocks. */
const UNFINISHED = 77
/** Too short for anybody who waits in vain, and enough for the played disk. */
const SHORT_MS = 200
/** Some looks of whoever waits for the kernel's lock. */
const LOOKS_MS = 30
const LONGS = 2

let locks: AskedLocks
let workers: LingeringWorker[]
let disks: SavingDisk[]
let system: System
let restore = (): void => {}
beforeEach(() => {
  locks = new AskedLocks()
  workers = []
  disks = []
  restore = playNoPrograms()
})
afterEach(async () => {
  for (const worker of workers) worker.vanish()
  for (const disk of disks) disk.vanish()
  finishSave(system)
  await system.stop().catch(() => {})
  restore()
})
function program(): Worker {
  const worker = new LingeringWorker(OnSetup.Ready)
  workers.push(worker)
  return worker as unknown as Worker
}
function disk(): Worker {
  const worker = new SavingDisk()
  disks.push(worker)
  return worker as unknown as Worker
}

/** A part of a mapped file, as its row says it. */
class Part {
  private readonly row: number
  private readonly longs: BigInt64Array
  constructor(part: number) {
    this.row = MEMORY_OBJECT_BASE + (part - 1) * MemoryPart.WORDS
    this.longs = new BigInt64Array(system.memory)
    this.set(MemoryPart.State, PartState.Full)
  }
  private set(field: MemoryPart, value: number): void {
    Atomics.store(system.kernel.words, this.row + field, value)
  }
  private long(field: MemoryPart): number {
    return (this.row + field) / LONGS
  }
  /** The number of the Worker that has it, one more than usual, or 0. */
  get holder(): number {
    return Atomics.load(system.kernel.words, this.row + MemoryPart.Busy)
  }
  get isSaved(): boolean {
    const { longs } = this
    return longs[this.long(MemoryPart.Brings)] === longs[this.long(MemoryPart.Saved)]
  }
  /** A Worker takes it, says that it brings something, and writes. That is where it is cut off. */
  isWrittenBy(worker: number): void {
    this.isTakenBy(worker)
    Atomics.add(this.longs, this.long(MemoryPart.Brings), 1n)
  }
  isTakenBy(worker: number): void {
    this.set(MemoryPart.Busy, worker + 1)
  }
  /** As the disk Worker does it, which never saves one that somebody has. */
  save(): void {
    expect(this.holder).toBe(0)
    Atomics.store(
      this.longs,
      this.long(MemoryPart.Saved),
      this.longs[this.long(MemoryPart.Brings)]!,
    )
  }
}

let part: Part
/** A system with a changed file and a mapped one. */
async function boot(options: SystemOptions = {}): Promise<void> {
  system = await System.boot({
    ...chosenCore,
    name: "last-parts",
    volume: "one",
    warm: SECOND + 1,
    workers: SECOND + 1,
    locks,
    counted: countedOn().counted,
    sources: { program, lanes: program, runner: program, disk },
    ...options,
  })
  change(system)
  part = new Part(await mapFile(system))
}
const heard = (): Promise<void> => heardOn(locks)
const isAsked = (): boolean => isLetGo(system.files.w)
/** The stop goes on until the disk is asked for the last save, with nobody gone yet. */
async function stopUntilAsked(end: Order["end"]): Promise<Promise<boolean>[]> {
  end()
  const stopping = system.stop()
  await until(isAsked)
  await heard()
  expect(workers.every(({ isEnded }) => isEnded)).toBe(true)
  // In a list, or this would wait for it.
  return [stopping]
}
/** The disk saves the mapped file and everything else. */
async function saveAll(stopping: Promise<boolean>): Promise<void> {
  part.save()
  expect(await takesAll(system, stopping)).toBe(true)
  expect(await stopping).toBe(true)
}
/** What has become of the Worker when the stop begins. */
interface Order {
  readonly how: string
  readonly end: () => void
}
const ORDERS: readonly Order[] = [
  { how: "the page was ending already", end: () => void system.kill(SECOND) },
  { how: "the page was ending without a mark", end: () => void system.kill(SECOND, false) },
  { how: "nobody had ended before", end: () => {} },
]

inRust.each(ORDERS)(
  "a Worker that $how ends while it writes into a mapped file: the file is free once the Worker is gone, and is saved",
  async ({ end }) => {
    await boot()
    part.isWrittenBy(SECOND)
    const [stopping] = await stopUntilAsked(end)
    // The disk is at work already, and this one has to wait.
    expect(part.holder).toBe(SECOND + 1)
    workers[SECOND]!.vanish()
    await until(() => part.holder === 0)
    expect(part.isSaved).toBe(false)
    await saveAll(stopping!)
  },
)

inRust(
  "a Worker with the kernel's lock and a mapped file gives both back once it is gone",
  async () => {
    await boot()
    part.isWrittenBy(SECOND)
    const keeper = new LockKeeper(system, SECOND)
    const before = system.kernel.words[G.Blocks]!
    keeper.take()
    keeper.cutOff(G.Blocks, UNFINISHED)
    const stopping = system.stop()
    await until(() => workers[SECOND]!.isEnded)
    await heard()
    expect(isAsked()).toBe(false)
    expect([part.holder, holderOf(system)]).toEqual([SECOND + 1, SECOND + 1])
    workers[SECOND]!.vanish()
    await until(isAsked)
    await until(() => part.holder === 0)
    expect(system.kernel.words[G.Blocks]).toBe(before)
    await saveAll(stopping)
  },
)

inRust(
  "a Worker that is gone while another one has the kernel's lock: its mapped file is free once that one is gone too",
  async () => {
    await boot()
    part.isWrittenBy(SECOND)
    new LockKeeper(system, HOME).take()
    const stopping = system.stop()
    await until(() => workers[SECOND]!.isEnded)
    workers[SECOND]!.vanish()
    await heard()
    await Bun.sleep(LOOKS_MS)
    expect(part.holder).toBe(SECOND + 1)
    workers[HOME]!.vanish()
    await until(() => part.holder === 0)
    await saveAll(stopping)
  },
)

inRust.each(ORDERS)(
  "a Worker that $how is gone just when the disk has the kernel's lock: its mapped file is free after that",
  async ({ end }) => {
    await boot()
    part.isWrittenBy(SECOND)
    const [stopping] = await stopUntilAsked(end)
    const keeper = new LockKeeper(system, DISK_OWNER)
    keeper.take()
    workers[SECOND]!.vanish()
    await heard()
    await Bun.sleep(LOOKS_MS)
    expect(part.holder).toBe(SECOND + 1)
    keeper.drop()
    await until(() => part.holder === 0)
    await saveAll(stopping!)
  },
)

inRust.each(ORDERS)(
  "a Worker that $how never goes: its mapped file isn't touched, and the stop says that it is lost",
  async ({ end }) => {
    await boot({ saveLimitMs: SHORT_MS })
    part.isWrittenBy(SECOND)
    const [stopping] = await stopUntilAsked(end)
    // The disk saves all the rest.
    expect(await takesAll(system, stopping!)).toBe(true)
    expect(await stopping).toBe(false)
    expect(part.holder).toBe(SECOND + 1)
    expect(hasUnsaved(system.files)).toBe(true)
    expect(system.saveFailure).toBe("The volume closed with unsaved changes.")
  },
)

inRust.each(ORDERS)(
  "nobody waits for a Worker that $how and only has a mapped file that is saved, and nobody buries it after the save",
  async ({ end }) => {
    await boot()
    part.isTakenBy(SECOND)
    const [stopping] = await stopUntilAsked(end)
    const recover = spyOn(system.kernel, "recover")
    workers[SECOND]!.vanish()
    await heard()
    expect(await takesAll(system, stopping!)).toBe(true)
    expect(await stopping).toBe(true)
    expect(recover).not.toHaveBeenCalled()
    recover.mockRestore()
  },
)

inRust.each(ORDERS)(
  "a browser that refuses to say whether a Worker that $how is gone: its mapped file isn't touched, and the stop says that it is lost",
  async ({ end }) => {
    await boot({ saveLimitMs: SHORT_MS })
    part.isWrittenBy(SECOND)
    const uncaught = await uncaughtIn(async () => {
      const [stopping] = await stopUntilAsked(end)
      locks.refuse(workers[SECOND]!.lockName)
      await heard()
      // Nobody can hear of that any more.
      workers[SECOND]!.vanish()
      expect(await takesAll(system, stopping!)).toBe(true)
      expect(await stopping).toBe(false)
    })
    expect(uncaught).toEqual([])
    expect(part.holder).toBe(SECOND + 1)
    expect(hasUnsaved(system.files)).toBe(true)
  },
)

inRust(
  "a Worker that has ended by itself just before the stop: its mapped file is free, and is saved",
  async () => {
    await boot()
    part.isWrittenBy(SECOND)
    workers[SECOND]!.vanish()
    const stopping = system.stop()
    await until(isAsked)
    await until(() => part.holder === 0)
    await saveAll(stopping)
  },
)

inRust(
  "a Worker that has ended by itself, and whose burial still waits for the kernel's lock at the stop: its mapped file is free after that",
  async () => {
    await boot({ onError: () => {} })
    part.isWrittenBy(SECOND)
    const keeper = new LockKeeper(system, HOME)
    keeper.take()
    workers[SECOND]!.vanish()
    await until(() => !system.remotes.has(SECOND))
    await heard()
    const stopping = system.stop()
    await Bun.sleep(LOOKS_MS)
    expect(part.holder).toBe(SECOND + 1)
    keeper.drop()
    await until(() => part.holder === 0)
    await saveAll(stopping)
  },
)

inRust(
  "a disk Worker that somebody else has brought: the end of a system sets no mapped file free for it, and says that one is lost",
  async () => {
    const life = Promise.withResolvers<void>()
    const startDisk = async ({ memory, at, life: name }: DiskSetup): Promise<Worker> => {
      void locks.request(lifeLock(name), {}, () => life.promise)
      formatFiles(memory, at, Durable.NO)
      return new PlayedWorker() as unknown as Worker
    }
    await boot({ startDisk })
    part.isWrittenBy(SECOND)
    // Its owner has it save all the rest before this system ends.
    Atomics.store(system.files.w, Head.DIRTY_INODES, END)
    finishSave(system)
    const recover = spyOn(system.kernel, "recover")
    const stopping = system.stop()
    await until(() => workers[SECOND]!.isEnded)
    workers[SECOND]!.vanish()
    await heard()
    expect(await stopping).toBe(false)
    expect(recover).not.toHaveBeenCalled()
    expect(part.holder).toBe(SECOND + 1)
    expect(hasUnsaved(system.files)).toBe(true)
    recover.mockRestore()
    life.resolve()
  },
)
