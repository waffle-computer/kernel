/** The disk Worker that a page has for itself: how it starts, what it says, and how the page ends it once everything is saved. */
import { DiskAccess } from "./own/disk-access.ts"
import type { Locks } from "../../store/disk/web-locks.ts"
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"
import {
  fileState,
  isClosed,
  isComingBack,
  isVolumeFree,
  letGo,
  letGoOnceSaved,
  setFileState,
} from "../../store/disk/disk-hold.ts"
import { NO_ERROR } from "../../store/disk/head-values.ts"
import type { Sign } from "../../store/disk/site-sign.ts"
import { hasUnsaved, isAllKept, type StoreWords } from "../../store/disk/unsaved.ts"
import { Errno, VfsErrnoError } from "../../vfs/errno.ts"
import { FileState, Head } from "../core.ts"
import { waitOnPage } from "../events/page-waits.ts"
import { errorOf, SavesLost } from "./disk-errors.ts"
import { reasonOf } from "../worker/script/error.ts"
import type { MakeWorker } from "./first-workers.ts"
import {
  type DiskTrouble,
  type EraseSetup,
  type FoundVolume,
  type FromDisk,
  type GoAhead,
  type MemorySetup,
  type OwnDiskSetup,
  TELL_EVERY_MS,
  type TellStage,
} from "./disk-messages.ts"
import { siteCleared } from "./site-cleared.ts"
import { OtherBuild } from "./needs-reload.ts"
import { StartClock, type StartLimit, TookTooLong, within } from "./start-limit.ts"
import { answerOr, NEVER_STUCK, type StuckVolume, stuckVolume } from "./stuck-volume.ts"

/** WebKit loses some wake-ups. */
const LOOK_MS = 50
/** The Worker has this much of the page's limit to close its file, once the tries are over, and no more than so long. */
const CLOSE_SHARE = 1 / 4
const CLOSE_MS = 1000

export interface DiskHooks {
  readonly source: WorkerSource
  readonly makeWorker?: MakeWorker | undefined
  readonly access?: DiskAccess | undefined
  readonly locks?: Locks | undefined
  readonly tellStage: TellStage
  readonly onError: (error: Error) => void
  /** Ends the wait for the volume, and with it the Worker. */
  readonly signal: AbortSignal | undefined
  /** From now on the Worker may touch the store. Before that, whatever ends it changes nothing there. */
  readonly onGoAhead?: ((sign: Promise<Sign>) => void) | undefined
  /** For its first word. The volume may be taken for much longer. */
  readonly startLimit?: StartLimit
  /** Settled when the Worker is gone. It has said that it is there before. The signal ends the wait. */
  readonly whenGone: (over: AbortSignal) => Promise<void>
  /** A test plays the browser. */
  readonly stuck?: StuckVolume
}
/** Nobody knows why, so it is a failure of the storage like any other. */
export const diskEnded = (): Error => new VfsErrnoError(Errno.EIO, "the disk Worker has ended")
/** Says that this page can't tell whether the Worker lives. */
export const OTHER_LOCKS = Symbol("other locks")

export class OwnDisk {
  /** What the Worker has said about its end. */
  trouble: DiskTrouble | undefined
  /** The volume as it was before this page has changed anything. Undefined until it is open, and for files in memory. */
  found: FoundVolume | undefined
  /** When the device has last finished something. */
  private movedAt = -Infinity
  private erasing?: StartClock
  /** The browser has ended it, and nothing else says so. */
  private isGone = false
  /** It has given the volume to others, and the page doesn't want it back any more. */
  private hasLetGo = false
  private ending: Promise<void> | undefined
  private readonly signed = Promise.withResolvers<Sign>()
  /** The site's sign, as the Worker has found it. It can come late, or never. */
  readonly sign = this.signed.promise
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
    let access: DiskAccess | undefined
    try {
      if ("core" in setup && setup.core && setup.name !== undefined) {
        access =
          hooks.access?.worker === disk.worker
            ? hooks.access
            : new DiskAccess(disk.worker, setup.life, hooks.locks ?? navigator.locks)
        if (!access.confirmed) await disk.waitForAccess(access)
        signal?.throwIfAborted()
      }
      disk.worker.postMessage(setup)
      const speaking = Promise.race([disk.here.promise, disk.opened.promise])
      await within(speaking, "the disk Worker", hooks.startLimit)
      hooks.onGoAhead?.(disk.sign)
      disk.worker.postMessage({ goAhead: true } satisfies GoAhead)
      void disk.watch(over.signal)
      if ("erase" in setup) await disk.waitForErasure()
      else await disk.opened.promise
      return disk
    } catch (error) {
      access?.end()
      await disk.end()
      throw error
    } finally {
      signal?.removeEventListener("abort", stop)
      over.abort()
    }
  }
  private async waitForAccess(access: DiskAccess): Promise<void> {
    const waiting = Promise.race([access.allowed, this.opened.promise])
    if (!(await within(waiting, "the disk Worker", this.hooks.startLimit))) throw OTHER_LOCKS
  }
  /** A mount can wait for another tab indefinitely. An erasure refuses a busy volume. */
  private async waitForErasure(): Promise<void> {
    this.erasing = new StartClock("the disk Worker", this.hooks.startLimit)
    try {
      await this.erasing.wait(this.opened.promise)
    } catch (error) {
      // After goAhead the Worker may already have deleted the file. Never retry that start.
      if (!(error instanceof TookTooLong)) throw error
      throw new VfsErrnoError(Errno.EIO, error.message)
    }
  }
  /** The browser may end it while it waits for the volume or mounts it. */
  private async watch(over: AbortSignal): Promise<void> {
    try {
      await this.hooks.whenGone(over)
      this.opened.reject(diskEnded())
    } catch (error) {
      this.opened.reject(error)
    }
  }
  private hear(data: FromDisk): void {
    this.erasing?.moved()
    if ("here" in data) this.here.resolve()
    else if ("stage" in data) this.hooks.tellStage(data.stage, data.detail)
    else if ("sign" in data) this.hearSign(data.sign)
    else if ("moved" in data) this.movedAt = performance.now()
    else if ("otherBuild" in data) this.opened.reject(new OtherBuild("the disk Worker"))
    else if ("otherLocks" in data) this.opened.reject(OTHER_LOCKS)
    else if ("trouble" in data) this.fail(data.trouble)
    else if ("erased" in data) this.opened.resolve()
    else if ("inDoubtSince" in data) this.hooks.onError(new SavesLost(data.inDoubtSince, true))
    else this.open(data)
  }
  /** The Worker may have waited for it before it closes the file, and the close then gets as much time as any other. */
  private hearSign(sign: Sign): void {
    this.movedAt = performance.now()
    this.signed.resolve(sign)
  }
  private open({ lostSince, isInDoubt, found }: Extract<FromDisk, { ready: number }>): void {
    this.found = found
    if (lostSince !== undefined) this.hooks.onError(new SavesLost(lostSince, isInDoubt))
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
  /**
   * The site's data was cleared, and that long ago the Worker would have said so. Chromium can keep it for good inside the call that
   * closes a file from before a clear. By itself the Worker would end the mount too. Whatever it still does, the page has said last what
   * became of the file, see `setFileState`.
   */
  endCleared(w: Int32Array): void {
    if (this.trouble || this.ending) return
    this.fail(siteCleared())
    setFileState(w, FileState.CLEARED)
  }
  /** Ends the Worker at once. Resolves when others can have the volume, and never rejects. */
  end(): Promise<void> {
    return (this.ending ??= this.leave())
  }
  private async leave(): Promise<void> {
    this.worker.terminate()
    // It sleeps when it has let go, and Chromium needs two seconds to end one that sleeps.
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
    this.hasLetGo = isVolumeFree(store.w)
    return isKept
  }
  private async saveLast(store: StoreWords, limitMs: number): Promise<boolean> {
    const { w } = store
    const wasClosed = hadLastSave(w)
    // The file closes also when the disk has refused its last save, and only a save that a sync waited for leaves its error. A volume
    // that doesn't come back puts one of its own there.
    const wasSaved = Atomics.load(w, Head.SYNC_ERRNO) === NO_ERROR
    await this.whileIn(w, isComingBack, this.untilQuiet(limitMs))
    if (wasClosed && !isOpen(w)) return wasSaved && !hasUnsaved(store)
    await this.saveAndClose(w, limitMs)
    const isSavedNow = isAllSaved(store)
    if (this.trouble || fileState(w) !== FileState.CLOSING) return isSavedNow
    // A file that never finishes closing may be gone, with all that was saved.
    return isSavedNow && (await answerOr(this.stuck.isThere(), false))
  }
  /**
   * The disk may take in a moment what it refuses now. So its Worker keeps the file and tries again, until the time for that is over
   * or the page is hidden or left. If the Worker gave the file back first, somebody else could have the volume by the next try. The
   * last part of the limit is for the close, and also a page that comes to that too late leaves the Worker as much time.
   */
  private async saveAndClose(w: Int32Array, limitMs: number): Promise<void> {
    const closeMs = Math.min(CLOSE_MS, limitMs * CLOSE_SHARE)
    const untilQuiet = this.untilQuiet(limitMs)
    const triesEnd = performance.now() + limitMs - closeMs
    letGoOnceSaved(w)
    await this.whileIn(w, isOpen, () => triesEnd)
    if (fileState(w) === FileState.OPEN) letGo(w)
    const closeEnd = performance.now() + closeMs
    await this.whileIn(w, isOpen, () => Math.max(untilQuiet(), closeEnd))
  }
  private get isWorking(): boolean {
    return !this.trouble && !this.isGone
  }
  /** When the device will have finished nothing for so long. That time begins with this call, and again whenever it finishes something. */
  private untilQuiet(limitMs: number): () => number {
    const started = performance.now()
    return () => Math.max(started, this.movedAt + TELL_EVERY_MS) + limitMs
  }
  private async whileIn(
    w: Int32Array,
    isSo: (w: Int32Array) => boolean,
    end: () => number,
  ): Promise<void> {
    while (isSo(w) && this.isWorking) {
      const left = end() - performance.now()
      if (left <= 0) return
      await fileChange(w, Math.min(left, LOOK_MS))
    }
  }
}
/**
 * The disk Worker has done its last save, and nothing was refused or came later. Whoever has changed a volume since this page gave it
 * away has found that save there. This page's mount is over then, and the error beside it is the kernel's own. A save that failed
 * before that counts as unsaved.
 */
export function isAllSaved(store: StoreWords): boolean {
  if (fileState(store.w) === FileState.CHANGED) return !hasUnsaved(store)
  return hadLastSave(store.w) && isAllKept(store)
}
const isOpen = (w: Int32Array): boolean =>
  fileState(w) === FileState.OPEN || fileState(w) === FileState.CLOSING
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
