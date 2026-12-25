/** The disk Worker that a page has for itself: how it starts, what it says, and how the page ends it once everything is saved. */
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"
import {
  fileState,
  isAway,
  isClosed,
  isComingBack,
  letGo,
  takeBack,
} from "../../store/disk/disk-hold.ts"
import { Flag, NO_ERROR } from "../../store/disk/head-values.ts"
import { hasUnsaved, isAllKept, type StoreWords } from "../../store/disk/unsaved.ts"
import { type OwnerLoss, OwnerLossReason } from "../../vfs/runtime-error.ts"
import { FileState, Head } from "../core.ts"
import { waitOnPage } from "../events/page-waits.ts"
import { errorOf, SavesLost } from "./disk-errors.ts"
import { reasonOf } from "../worker/script-error.ts"
import type { MakeWorker } from "./first-workers.ts"
import {
  type DiskTrouble,
  type EraseSetup,
  type FromDisk,
  type GoAhead,
  type MemorySetup,
  type OwnDiskSetup,
  TELL_EVERY_MS,
  type TellStage,
} from "./disk-messages.ts"
import { type StartLimit, within } from "./start-limit.ts"
import { answerOr, NEVER_STUCK, type StuckVolume, stuckVolume } from "./stuck-volume.ts"

/** WebKit loses some wake-ups. */
const LOOK_MS = 50

export interface DiskHooks {
  readonly source: WorkerSource
  readonly makeWorker?: MakeWorker | undefined
  readonly tellStage: TellStage
  readonly onError: (error: Error) => void
  /** Ends the wait for the volume, and with it the Worker. */
  readonly signal: AbortSignal | undefined
  /** From now on the Worker may touch the store. Before that, whatever ends it changes nothing there. */
  readonly onGoAhead?: (() => void) | undefined
  /** For its first word. The volume may be taken for much longer. */
  readonly startLimit?: StartLimit
  /** Settled when the Worker is gone. It has said that it is there before. The signal ends the wait. */
  readonly whenGone: (over: AbortSignal) => Promise<void>
  /** A test plays the browser. */
  readonly stuck?: StuckVolume
}
export const DISK_ENDED = "the disk Worker has ended"
/** Says that this page can't tell whether the Worker lives. */
export const OTHER_LOCKS = Symbol("other locks")

export class OwnDisk {
  /** What the Worker has said about its end. */
  trouble: DiskTrouble | undefined
  /** When the device has last finished something. */
  private movedAt = -Infinity
  /** It has given its file and its lock back, and won't take them again. */
  private hasLetGo = false
  /** The browser has ended it, and nothing else says so. */
  private isGone = false
  private ending: Promise<void> | undefined
  private readonly here = Promise.withResolvers<void>()
  private readonly opened = Promise.withResolvers<void>()
  private readonly lost = Promise.withResolvers<void>()

  private constructor(
    readonly worker: Worker,
    private readonly hooks: DiskHooks,
    private readonly stuck: StuckVolume,
  ) {
    worker.onmessage = ({ data }: MessageEvent<FromDisk>) => this.hear(data)
    worker.onerror = (event) =>
      this.opened.reject(new Error(`disk Worker: ${reasonOf(hooks.source, event)}`))
  }
  /** Settled when the volume is mounted, or erased. Rejects with why it can't be, or with `OTHER_LOCKS`, once the Worker is ended. */
  static async start(
    setup: OwnDiskSetup | MemorySetup | EraseSetup,
    hooks: DiskHooks,
  ): Promise<OwnDisk> {
    const { signal, makeWorker = createModuleWorker } = hooks
    signal?.throwIfAborted()
    const { stuck = setup.name === undefined ? NEVER_STUCK : stuckVolume(setup) } = hooks
    const disk = new OwnDisk(makeWorker(hooks.source), hooks, stuck)
    const over = new AbortController()
    const stop = (): void => disk.opened.reject(signal?.reason)
    signal?.addEventListener("abort", stop, { once: true })
    try {
      disk.worker.postMessage(setup)
      const speaking = Promise.race([disk.here.promise, disk.opened.promise])
      await within(speaking, "the disk Worker", hooks.startLimit)
      hooks.onGoAhead?.()
      disk.worker.postMessage({ goAhead: true } satisfies GoAhead)
      void disk.watch(over.signal)
      await disk.opened.promise
      return disk
    } catch (error) {
      await disk.end()
      throw error
    } finally {
      signal?.removeEventListener("abort", stop)
      over.abort()
    }
  }
  /** The browser may end it while it waits for the volume or mounts it. */
  private async watch(over: AbortSignal): Promise<void> {
    try {
      await this.hooks.whenGone(over)
      this.opened.reject(new Error(DISK_ENDED))
    } catch (error) {
      this.opened.reject(error)
    }
  }
  private hear(data: FromDisk): void {
    if ("here" in data) this.here.resolve()
    else if ("stage" in data) this.hooks.tellStage(data.stage, data.detail)
    else if ("moved" in data) this.movedAt = performance.now()
    else if ("otherLocks" in data) this.opened.reject(OTHER_LOCKS)
    else if ("trouble" in data) this.fail(data.trouble)
    else if ("erased" in data) this.opened.resolve()
    else this.open(data.lostSince)
  }
  private open(lostSince: number | undefined): void {
    if (lostSince !== undefined) this.hooks.onError(new SavesLost(lostSince))
    this.opened.resolve()
  }
  /**
   * Settled when the Worker has said that it saves nothing any more, and others can have the volume. That says it also when the
   * browser never frees the Worker's Web Lock.
   */
  get whenLost(): Promise<void> {
    return this.lost.promise
  }
  /** Whoever hears of it may open the files again at once, so the Worker is ended before. */
  private fail(trouble: DiskTrouble): void {
    this.trouble = trouble
    this.opened.reject(errorOf(trouble))
    void this.end().then(this.lost.resolve)
  }
  /** Ends the Worker at once. Resolves when others can have the volume, and never rejects. */
  end(): Promise<void> {
    return (this.ending ??= this.leave())
  }
  private async leave(): Promise<void> {
    this.worker.terminate()
    if (!this.hasLetGo) await this.stuck.free()
  }

  /**
   * Has it save everything and close the file. Waits as long as the device takes something, and then for `limitMs`, but no longer
   * than until the Worker is `gone`. Answers whether all is saved: a file that takes long only to close has its last save behind
   * it. A page that has given its file to others before doesn't take it back for that: what its programs wrote since is lost as in
   * a crash, and like what the disk refused by then, it is not saved.
   */
  async close(store: StoreWords, limitMs: number, gone?: Promise<void>): Promise<boolean> {
    void gone?.then(() => (this.isGone = true))
    const isKept = await this.saveLast(store, limitMs)
    this.hasLetGo = isAway(store.w)
    return isKept
  }
  private async saveLast(store: StoreWords, limitMs: number): Promise<boolean> {
    const { w } = store
    const wasClosed = hadLastSave(w)
    // The file closes also when the disk has refused its last save, and only a save that a sync waited for leaves its error. A volume
    // that doesn't come back puts one of its own there.
    const wasSaved = Atomics.load(w, Head.SYNC_ERRNO) === NO_ERROR
    await this.whileIn(w, isComingBack, limitMs)
    if (wasClosed && !isOpen(w)) return wasSaved && !hasUnsaved(store)
    await this.giveUp(w, limitMs)
    if (fileState(w) === FileState.CLOSED) await this.tryAgain(store, limitMs)
    const isSavedNow = isAllSaved(store)
    if (this.trouble || fileState(w) !== FileState.CLOSING) return isSavedNow
    // A file that never finishes closing may be gone, with all that was saved.
    return isSavedNow && (await answerOr(this.stuck.isThere(), false))
  }
  /**
   * The disk may take in a moment what it has refused in the last save. So the file is opened once more, and as while programs run,
   * its Worker tries again by itself. If somebody else has the volume by now, nobody can.
   */
  private async tryAgain(store: StoreWords, limitMs: number): Promise<void> {
    const { w } = store
    const canHelp = (): boolean => !isAllKept(store) && !hasFailed(w) && this.isWorking
    if (!canHelp()) return
    const end = performance.now() + limitMs
    takeBack(w)
    while (canHelp() && performance.now() < end) await fileChange(w, LOOK_MS)
    await this.giveUp(w, limitMs)
  }
  /** Waits until it is saved and closed, or until the Worker has left the line for it. */
  private giveUp(w: Int32Array, limitMs: number): Promise<void> {
    letGo(w)
    return this.whileIn(w, isOnItsWay, limitMs)
  }
  private get isWorking(): boolean {
    return !this.trouble && !this.isGone
  }
  private async whileIn(
    w: Int32Array,
    isSo: (w: Int32Array) => boolean,
    limitMs: number,
  ): Promise<void> {
    const started = performance.now()
    while (isSo(w) && this.isWorking) {
      const quietFrom = Math.max(started, this.movedAt + TELL_EVERY_MS)
      const left = quietFrom + limitMs - performance.now()
      if (left <= 0) return
      await fileChange(w, Math.min(left, LOOK_MS))
    }
  }
}
/** The store takes no change any more, whatever the disk does. */
const hasFailed = (w: Int32Array): boolean => Atomics.load(w, Head.FAILED) !== Flag.DOWN
/** The disk Worker has done its last save, and nothing was refused or came later. */
export const isAllSaved = (store: StoreWords): boolean => hadLastSave(store.w) && isAllKept(store)
const isOpen = (w: Int32Array): boolean =>
  fileState(w) === FileState.OPEN || fileState(w) === FileState.CLOSING
/** The disk Worker has the file, or may still get it. */
const isOnItsWay = (w: Int32Array): boolean => isOpen(w) || fileState(w) === FileState.RETURNING
/** The disk Worker says that it closes the file only once its last save is done. */
const hadLastSave = (w: Int32Array): boolean => isClosed(w) || fileState(w) === FileState.CLOSING

async function fileChange(w: Int32Array, limitMs: number): Promise<void> {
  const waiting = waitOnPage(w, Head.FILE_STATE, fileState(w), limitMs)
  if (!waiting.async) return
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, limitMs)
  void waiting.value.then(() => resolve())
  await promise
  clearTimeout(timer)
}

const REASONS: Partial<Readonly<Record<FileState, OwnerLossReason>>> = {
  [FileState.CHANGED]: OwnerLossReason.Superseded,
  [FileState.CLEARED]: OwnerLossReason.StorageLost,
}
const LOSSES: Readonly<Record<OwnerLossReason, string>> = {
  [OwnerLossReason.Superseded]: "Another owner has taken the workspace, or written to it",
  [OwnerLossReason.StorageLost]: "The site's data was cleared, and the workspace with it",
  [OwnerLossReason.Fault]: "The storage of the workspace has failed",
}
/** Why the volume is gone, now that its Worker is. */
export function lossOf(w: Int32Array, trouble: DiskTrouble | undefined): OwnerLoss {
  const reason = REASONS[fileState(w)] ?? OwnerLossReason.Fault
  return { reason, message: trouble?.message ?? LOSSES[reason] }
}
