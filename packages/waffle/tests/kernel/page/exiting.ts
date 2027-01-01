/** Workers and a disk that stay when the page ends them, and a browser that may not say whether they are gone. */
import type { DiskSetup } from "../../../kernel/page/disk-messages.ts"
import type { System } from "../../../kernel/page/system.ts"
import type { WorkerSetup } from "../../../kernel/worker/start/join.ts"
import { Durable, END, FileState, Head } from "../../../kernel/tables/store.ts"
import { isLetGo, setFileState } from "../../../store/disk/disk-hold.ts"
import { lifeLock } from "../../../store/disk/disk-watch.ts"
import { hasUnsaved } from "../../../store/disk/unsaved.ts"
import { answered } from "../../../store/disk/web-locks.ts"
import { formatFiles } from "../core.ts"
import { besideOf } from "./systems.ts"
import { PlayedLocks, PlayedWorker } from "./played.ts"

/** What a Worker does with the tables that the page sends it. */
export const OnSetup = {
  Ready: "says that it can take programs",
  Late: "has them for a while before it takes its lock",
} as const
export type OnSetup = (typeof OnSetup)[keyof typeof OnSetup]

/** The browser frees its Web Lock only when the test says so, however long ago it was ended. */
export class LingeringWorker extends PlayedWorker {
  lockName = ""
  /** What lets it touch the tables, as long as the page doesn't take that back. */
  birth = 0
  constructor(private readonly onSetup: OnSetup) {
    super()
  }
  override postMessage(message?: unknown): void {
    if (!hasKey(message, "setup")) return super.postMessage(message)
    const { setup } = message as { readonly setup: Pick<WorkerSetup, "lockName" | "birth"> }
    this.lockName = setup.lockName
    this.birth = setup.birth
    if (this.onSetup === OnSetup.Late) return
    super.postMessage(message)
    this.onmessage!({ data: { ready: true } })
  }
  override terminate(): void {
    this.isEnded = true
  }
}
/** Mounts an empty volume. The test does its last save. */
export class SavingDisk extends PlayedWorker {
  protected setup: DiskSetup | undefined
  override postMessage(message?: unknown): void {
    if (hasKey(message, "goAhead")) return this.mount()
    this.setup = message as DiskSetup
    const lockName = lifeLock(this.setup.life)
    super.postMessage({ setup: { lockName } })
    this.onmessage!({ data: { here: true, lockName } })
  }
  override terminate(): void {
    this.isEnded = true
  }
  protected mount(): void {
    const { memory, at } = this.setup!
    formatFiles(memory, at, Durable.NO)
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
/** Can refuse to say when a name is free, or say it late. */
export class AskedLocks extends PlayedLocks {
  private readonly open = new Set<Question>()
  private readonly late = new Map<string, Promise<void>>()
  override request<T>(
    name: string,
    options: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    if (options.mode !== "shared") return super.request(name, options, use)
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
  /** Refuses what is open about this name. */
  refuse(name: string): void {
    for (const question of this.open) if (question.name === name) question.refuse()
  }
  /** The page hears that this one was free once the function that this answers is called. */
  willSayLate(name: string): () => void {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.late.set(name, promise)
    return resolve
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
