/** The disk Worker that a page has for itself: how it starts, what it says, and how the page ends it once everything is saved. */
import { createModuleWorker, type WorkerSource } from "../../browser/worker/source.ts"
import {
  fileState,
  hadLastSave,
  isComingBack,
  isVolumeFree,
  letGo,
  letGoOnceSaved,
  setFileState,
} from "../../store/disk/disk-hold.ts"
import { Failed, NO_ERROR } from "../../store/disk/head-values.ts"
import type { Sign } from "../../store/disk/site-sign.ts"
import { hasUnsaved, isAllKept, type StoreWords } from "../../store/disk/unsaved.ts"
import { Errno, VfsErrnoError } from "../../vfs/errno.ts"
import { Doing, G } from "../tables/layout.ts"
import { FileState, Head } from "../tables/store.ts"
import { waitOnPage } from "../tables/page-wait.ts"
import { errorOf, SavesLost } from "./disk-errors.ts"
import { reasonOf } from "../worker/script/error.ts"
import type { GoAhead } from "../worker/start/seen.ts"
import type { CountedMemory } from "./memory/counted-memory.ts"
import type { MakeWorker } from "./first-workers.ts"
import {
  type DiskTrouble,
  type EraseSetup,
  type FoundVolume,
  type FromDisk,
  type MemorySetup,
  type OwnDiskSetup,
  TELL_EVERY_MS,
  type TellStage,
} from "./disk-messages.ts"
import { siteCleared } from "./site-cleared.ts"
import { OtherBuild, OtherLocks } from "./needs-reload.ts"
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
  readonly counted?: CountedMemory | undefined
  readonly tellStage: TellStage
  readonly onError: (error: Error) => void
  /** Ends the wait for the volume, and with it the Worker. */
  readonly signal: AbortSignal | undefined
  /** It was sent the tables. */
  readonly onSent?: (() => void) | undefined
  /** From now on the Worker may touch the store. Before that, whatever ends it changes nothing there. */
  readonly onGoAhead?: ((sign: Promise<Sign>) => void) | undefined
  /** For its first word. The volume may be taken for much longer. */
  readonly startLimit?: StartLimit
  /** Whether the page finds the Worker's own lock taken. One that has other Web Locks holds it where the page can't see it. */
  readonly isSeen: (lockName: string) => Promise<boolean>
  /** Wait for the lifetime lock after the Worker has spoken or the page has ended it. */
  readonly whenGone: (over: AbortSignal) => Promise<void>
  /** A test plays the browser. */
  readonly stuck?: StuckVolume
}
/** Nobody knows why, so it is a failure of the storage like any other. */
export const diskEnded = (): Error => new VfsErrnoError(Errno.EIO, "the disk Worker has ended")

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
  /** Settled when the volume is mounted, or erased. Rejects with why it can't be, once the Worker is ended. */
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
      // Not before: one that never got this has nothing to give back, unless it was prepared with the tables.
      if ("core" in setup && setup.name !== undefined) hooks.counted?.sentToDisk(disk.worker)
      hooks.onSent?.()
      const speaking = Promise.race([disk.here.promise, disk.opened.promise])
      await within(speaking, "the disk Worker", hooks.startLimit)
      hooks.onGoAhead?.(disk.sign)
      disk.worker.postMessage({ goAhead: true } satisfies GoAhead)
      hooks.counted?.diskTookOver(disk.worker)
      void disk.watch(over.signal)
      if ("erase" in setup) await disk.waitForErasure()
      else await disk.opened.promise
      return disk
    } catch (error) {
      await disk.end()
      throw error
    } finally {
      signal?.removeEventListener("abort", stop)
      over.abort()
    }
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
    if ("bufferNews" in data) return
    this.erasing?.moved()
    if ("here" in data) this.look(data.lockName).catch(this.opened.reject)
    else if ("stage" in data) this.hooks.tellStage(data.stage, data.detail)
    else if ("sign" in data) this.hearSign(data.sign)
    else if ("moved" in data) this.movedAt = performance.now()
    else if ("otherBuild" in data) this.opened.reject(new OtherBuild("the disk Worker"))
    else if ("otherLocks" in data) this.opened.reject(new OtherLocks())
    else if ("trouble" in data) this.fail(data.trouble)
    else if ("erased" in data) this.opened.resolve()
    else if ("inDoubtSince" in data) this.hooks.onError(new SavesLost(data.inDoubtSince, true))
    else this.open(data)
  }
  /** One that has ended since doesn't answer, and `start` waits no longer for it than for one that says nothing at all. */
  private async look(lockName: string): Promise<void> {
    if (await this.hooks.isSeen(lockName)) return this.here.resolve()
    this.worker.postMessage({ goAhead: false } satisfies GoAhead)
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
    if (this.hooks.counted) this.hooks.counted.endDisk(this.worker, this.hooks.whenGone)
    else this.worker.terminate()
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
    const wasClosed = hadLastSave(fileState(w))
    // The file closes also when the disk has refused its last save, and only a save that a sync waited for leaves its error. A volume
    // that doesn't come back puts one of its own there.
    const wasSaved = Atomics.load(w, Head.SYNC_ERRNO) === NO_ERROR
    const returning = (state: FileState): boolean => isComingBack(w, state)
    const state = await this.whileIn(w, returning, this.untilQuiet(limitMs))
    if (wasClosed && !isOpen(state)) return wasSaved && !hasUnsaved(store)
    // A close that was already under way can use up the whole wait for the file to come back.
    if (!returning(state)) await this.saveAndClose(w, limitMs)
    if (this.trouble || fileState(w) !== FileState.CLOSING) return isAllSaved(store)
    // A file that never finishes closing may be gone, with all that was saved.
    const isThere = await answerOr<boolean | undefined>(this.stuck.isThere(), undefined)
    // A browser that is slow to close a file is slow to look for it too. Once the file has closed, it is like any other.
    return isAllSaved(store) && (isThere ?? fileState(w) !== FileState.CLOSING)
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
  /** Read before the page ends the Worker itself. Only the Worker knows which storage call has not returned. */
  failure(store: StoreWords, words: Int32Array): string {
    const { w } = store
    if (this.trouble) return this.trouble.message
    if (this.isGone) return "The disk Worker ended before it confirmed the save."
    if (Atomics.load(w, Head.FAILED) === Failed.IN_DOUBT) return "The final flush failed."
    if (Atomics.load(w, Head.SYNC_ERRNO) !== NO_ERROR) return "The disk refused the last save."
    const state = fileState(w)
    if (state !== FileState.OPEN) {
      // The close can finish while the page is still checking that the file exists.
      if (state === FileState.CLOSING || !hasUnsaved(store))
        return "The page could not confirm the file while it was closing."
      if (isComingBack(w, state)) return "The page was waiting to get the volume back."
      return "The volume closed with unsaved changes."
    }
    const doing = Atomics.load(words, G.DiskDoing)
    if (doing === Doing.Flush) return "The page was waiting for a disk flush."
    if (doing === Doing.Write) return "The disk Worker was writing the volume."
    if (doing === Doing.Load) return "The disk Worker was reading the volume."
    if (doing === Doing.Sleep) return "The disk Worker was asleep."
    return "The disk Worker did not confirm the last save."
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
    isSo: (state: FileState) => boolean,
    end: () => number,
  ): Promise<FileState> {
    for (;;) {
      const seen = fileState(w)
      if (!this.isWorking || !isSo(seen)) return seen
      const left = end() - performance.now()
      if (left <= 0) return seen
      await fileChange(w, seen, Math.min(left, LOOK_MS))
    }
  }
}
/**
 * The disk Worker has done its last save, and nothing was refused or came later. Whoever has changed a volume since this page gave it
 * away has found that save there. This page's mount is over then, and the error beside it is the kernel's own. A save that failed
 * before that counts as unsaved.
 */
export function isAllSaved(store: StoreWords): boolean {
  const state = fileState(store.w)
  if (state === FileState.CHANGED) return !hasUnsaved(store)
  return hadLastSave(state) && isAllKept(store)
}
const isOpen = (state: FileState): boolean =>
  state === FileState.OPEN || state === FileState.CLOSING

async function fileChange(w: Int32Array, seen: FileState, limitMs: number): Promise<void> {
  const waiting = waitOnPage(w, Head.FILE_STATE, seen, limitMs)
  if (!waiting.async) return
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, limitMs)
  void waiting.value.then(() => resolve())
  await promise
  clearTimeout(timer)
}
