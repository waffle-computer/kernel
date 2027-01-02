/** Workers and a disk that stay when the page ends them, and a browser that may not say whether they are gone. */
import type { DiskSetup, MemorySetup } from "../../../kernel/page/disk-messages.ts"
import { CountedMemory } from "../../../kernel/page/memory/counted-memory.ts"
import type { RunnerSetup } from "../../../kernel/lane/messages.ts"
import type { System } from "../../../kernel/page/system.ts"
import type { WorkerSetup } from "../../../kernel/worker/start/join.ts"
import type { GoAhead } from "../../../kernel/worker/start/seen.ts"
import { Durable, END, FileState, Head } from "../../../kernel/tables/store.ts"
import { defaultSharedMemoryPlatform } from "../../../memory/platform.ts"
import { SharedMemoryLedger } from "../../../memory/reservations.ts"
import { isLetGo, setFileState } from "../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { answered } from "../../../store/disk/web-locks.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Access } from "../../../kernel/tables/layout.ts"
import { formatFiles, RustCore } from "../core.ts"
import { PAGES } from "../core/mapping-fixture.ts"
import { giveMemory } from "../given-memory.ts"
import { beginPart, SIZE } from "../shared-memory/delivery/fixture.ts"
import { besideOf } from "./systems.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"

/** What a Worker does with the tables that the page sends it. */
export const OnSetup = {
  Ready: "says that it can take programs",
  Silent: "says nothing",
  Late: "has them for a while before it takes its lock",
  Mounting: "takes its lock, and is not done with its files yet",
  Throw: "never gets them",
} as const
export type OnSetup = (typeof OnSetup)[keyof typeof OnSetup]
export const NO_MEMORY = "no memory for the message"

/** The browser frees its Web Lock only when the test says so, however long ago it was ended. */
export class LingeringWorker extends PlayedWorker {
  lockName = ""
  /** What lets it touch the tables, as long as the page doesn't take that back. */
  birth = 0
  /** What one for a program with an adapter was sent. */
  runner: RunnerSetup | undefined
  /** Whether the page saw its lock, once the page has said so. */
  goAhead: boolean | undefined
  constructor(private readonly onSetup: OnSetup) {
    super()
  }
  override postMessage(message?: unknown): void {
    if (hasKey(message, "goAhead")) this.goAhead = (message as GoAhead).goAhead
    if (hasKey(message, "lane")) this.runner = message as RunnerSetup
    if (!hasKey(message, "setup")) return super.postMessage(message)
    if (this.onSetup === OnSetup.Throw) throw new RangeError(NO_MEMORY)
    const { setup } = message as { readonly setup: Pick<WorkerSetup, "lockName" | "birth"> }
    this.lockName = setup.lockName
    this.birth = setup.birth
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
export class SavingDisk extends PlayedWorker {
  /** The name of the system that it is for. */
  systemName = ""
  /** Whether the page saw its lock, once the page has said so. */
  goAhead: boolean | undefined
  protected setup: DiskSetup | MemorySetup | undefined
  constructor(private readonly onSetup: OnSetup = OnSetup.Ready) {
    super()
  }
  override postMessage(message?: unknown): void {
    if (hasKey(message, "goAhead")) {
      this.goAhead = (message as GoAhead).goAhead
      if (this.goAhead && this.onSetup !== OnSetup.Mounting) this.mount()
      return
    }
    // It may answer when it has let go, and only hears of the buffers of mapped files.
    if (this.setup) return
    if (this.onSetup === OnSetup.Throw) throw new RangeError(NO_MEMORY)
    this.setup = message as DiskSetup | MemorySetup
    this.systemName = this.setup.life
    if (this.onSetup === OnSetup.Late) return
    const lockName = lifeLock(this.systemName)
    super.postMessage({ setup: { lockName } })
    if (this.onSetup !== OnSetup.Silent) this.onmessage!({ data: { here: true, lockName } })
  }
  override terminate(): void {
    this.isEnded = true
  }
  protected mount(): void {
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
export class AskedLocks extends PlayedLocks {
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

/** Shared memory, and how many bytes of it count now. */
export function countedOn() {
  const ledger = new SharedMemoryLedger(defaultSharedMemoryPlatform)
  return {
    counted: new CountedMemory(ledger.openRuntime(defaultSharedMemoryPlatform)),
    reserved: (): number => ledger.snapshot().reservedBytes,
    /** Only the buffers of mapped files, one number for each. */
    mapped: (): number[] => {
      const sizes = ledger.snapshot().holders.map(({ declaredBytes }) => declaredBytes)
      return sizes.filter((size) => size === SIZE)
    },
  }
}
export const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}
/** The browser has given each lock that is free now to whoever waits for it, and the page has gone on after that. */
export async function heardOn(locks: AskedLocks): Promise<void> {
  await Bun.sleep(0)
  await answered(locks)
  await Bun.sleep(0)
}
const CHANGED_BYTES = 4096
/** Its volume has a file that is not saved yet. */
export function change(system: System): void {
  // The played disk mounts files that need no save.
  Atomics.store(system.files.w, Head.DURABLE, Durable.DISK)
  besideOf(system).root.put("/changed", new Uint8Array(CHANGED_BYTES))
}
/** A program maps a page of a file, and each Worker of the system has the buffer for it. Answers the number of that part. */
export async function mapFile(system: System): Promise<number> {
  const { world, system: program } = besideOf(system.kernel)
  const { core } = world.kernel
  if (!(core instanceof RustCore)) throw new Error("mapping needs the core in Rust")
  const { slot } = program.task
  core.setMemoryPages(giveMemory(world.kernel, slot, PAGES, PAGES), PAGES)
  const access = Access.Read | Access.Write
  const fd = program.open("/mapped", { how: Open.CREAT, access })
  const { part } = beginPart(core, slot, fd)
  if ((await system.buffers!.request(part)) !== 0) throw new Error("the buffer has not come")
  return part
}
export const finishSave = ({ files }: System): void => setFileState(files.w, FileState.CLOSED)
/** The disk takes all changes, and closes its file once the page has asked for that. False when the page never asks. */
export async function takesAll(system: System, stopping: Promise<boolean>): Promise<boolean> {
  const { files } = system
  let isOver = false
  void stopping.then(() => (isOver = true))
  await until(() => isLetGo(files.w) || isOver)
  if (!isLetGo(files.w) || !hasUnsaved(files)) return false
  Atomics.store(files.w, Head.DIRTY_INODES, END)
  finishSave(system)
  return true
}
