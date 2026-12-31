import { Errno } from "../../kernel/tables/files.ts"
import { isDirty, isInDoubt } from "../../kernel/tables/disk.ts"
import type { PageLoader } from "../../kernel/core.ts"
import { loseDisk } from "./answers.ts"
import {
  DiskHold,
  DiskState,
  FileState,
  Head,
  type Layout,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  LossState,
} from "../../kernel/tables/store.ts"
import { nextTurn, sleep } from "../../kernel/tables/sleep.ts"
import { Outdated } from "./damage.ts"
import type { SharedDisk } from "./disk.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import {
  fileState,
  type Heard,
  hearLetGo,
  isHeard,
  isHidden,
  isLetGo,
  isOnceSaved,
  isStopped,
  setFileState,
} from "./disk-hold.ts"
import { Flag } from "./head-values.ts"
import { hasUnsaved, hasUnsavedInFiles, isAllKept } from "./unsaved.ts"
import { within } from "../patience.ts"

/** Commit once programs have been quiet this long, as today. */
const QUIET_MS = 40
/** Half of what a page that is left waits. A last save that took longer is not done once more. */
const SAVE_AGAIN_WITHIN_MS = 125
/** And at the latest this long after the first change, as today. */
const LATEST_MS = 5000
/** Room for deletions is set aside when nothing was saved for this long. */
const ASIDE_AFTER_MS = 1000
/** The flushes that a first save needs are made ahead when no program has needed the disk for this long. */
const AHEAD_AFTER_MS = 100
/** Ask the browser this often, while something is saved, whether the file is still the site's. An answer takes about half a millisecond. */
const ASK_EVERY_MS = 1000
/** While the browser has not answered yet, look this often whether it has, and whether the file is to be given up. */
const LOOK_MS = 5
/** WebKit loses some wake-ups of `Atomics.waitAsync`, so look this often whether programs have changed something. */
const LOOK_FOR_CHANGES_MS = 250
/** A message of the page waits no longer than this for a Worker that finds work again and again, and for what it is just doing. */
const HEAR_EVERY_MS = 50
/** And this often in line for the lock, whether the page is hidden again. A phone may stop it a moment later. */
const LOOK_IN_LINE_MS = 50
/** So long mapped files may have for themselves, before programs that wait for the disk have their turn again. */
const MAPPED_MS = 100
/** A browser that has not said by then how much room there is does not say it at all. */
const ROOM_MS = 5000
const CLEARED = "the site's data was cleared"
/** Work that ends the open file this many times in a row is not the browser's restart but a device that fails. */
export const LOSSES_MOST = 3
/** A page must not hang when the disk Worker is gone. */
const PAGE_LIMIT_MS = 10_000

/** Sleep until `DISK_WAKE` is not `wake` any more, for `limitMs` at most. */
export type DiskSleep = (wake: number, limitMs: number) => void

/** Files that programs have mapped. The last bytes of those are in buffers that only this Worker saves. */
export interface MappedFiles {
  readonly hasAny: boolean
  /** Something isn't in the files' pages yet. */
  readonly isDirty: boolean
  /** The same, but not what waits for its next try after a failure. */
  readonly isDue: boolean
  /** A save has begun and isn't through. */
  readonly isSaving: boolean
  readonly hasUnmapped: boolean
  /** Another number whenever there is more to save. */
  readonly changes: number
  /** `undefined` when it isn't through. Then the next call goes on with it. */
  save(want: number, limitMs: number): Promise<MappedSave | undefined>
  /** The same without a wait, and the file does not grow for it. In the last save it takes no more places than the disk gives it. */
  saveNow(want: number, isLast?: boolean): MappedSave | undefined
  /** Until a save that isn't through can go on, or so long. */
  settle(limitMs: number): Promise<void>
  sweep(limitMs: number): Promise<void>
}
export interface MappedSave {
  /** The last sync that was asked for before it began. Whoever asks later needs one more. */
  readonly want: number
  /** Of what could not be saved, or 0. */
  readonly errno: number
}

/** What the loop needs of a volume's file beyond its bytes. */
export interface OpenFile extends DiskFile {
  readonly isLost: boolean
  /** It was closed only because the browser stops the page. That says nothing about the device. */
  readonly wasStopped?: boolean
  /**
   * There while the browser may still have something to say about a clear of the site's data: until it has first told how to know one, or
   * never will, and for a while after a question about the file that it didn't answer. Then it is settled, and gone.
   */
  readonly looking?: Promise<void> | undefined
  /** There while nobody knows the site's sign yet, but the browser may still tell it. Then it is settled, and gone. */
  readonly signComing?: Promise<void> | undefined
  /** Whether the site's data is still there. May be asked at any time, also while the file is closed. */
  isSiteKept(): Promise<boolean>
  isCurrent(): Promise<boolean>
  /** The signal ends the wait for a browser that doesn't give the file yet. */
  reopen(signal?: AbortSignal): Promise<boolean>
  /** How much more the site may store, or `undefined` when nobody knows. */
  bytesLeft?(): Promise<number | undefined>
}
/** What the page posts to this Worker beside the store. It is heard only in the event loop, so not during a `DiskSleep`. */
export interface DiskMail {
  /** A message is on its way. The page wakes this Worker after each one. */
  isDue(): boolean
  /** Settled once that may have changed. */
  heard(): Promise<void>
}
export interface DiskJob {
  readonly w: Int32Array
  readonly at: Layout
  /** The disk Worker's number in the store. */
  readonly owner: number
  readonly disk: SharedDisk
  readonly file: OpenFile
  readonly mapped?: MappedFiles | undefined
  readonly sleep?: DiskSleep
  /** Only a stored volume with the core in Rust gets any. */
  readonly mail?: DiskMail | undefined
  /** The volume's lock: take it, which can take as long as another tab lives, or give it back. The signal ends the wait. */
  takeLock(signal: AbortSignal): Promise<void>
  giveLockBack(): Promise<void>
  /**
   * Hears as soon as something stands in the way of saving what programs change: the error of a disk that does not take it, or 0
   * for the first change after the file was given up that would be lost with this memory. `undefined` says that nothing does any more.
   * It hears the same error once more when the store has failed for good.
   */
  onUnsaved?(refusal: number | undefined): void
}

/** Why a mount is over, although this Worker is well. */
export class MountOver extends Error {
  constructor(
    readonly state: FileState,
    message: string,
  ) {
    super(message)
  }
}

/** The disk Worker's life. It sleeps while nothing changes. An error it did not expect ends the volume, not in silence. */
export async function runDisk(job: DiskJob): Promise<never> {
  const { w, at, owner } = job
  const loop = new DiskLoop(job)
  try {
    loop.askRoom()
    for (;;) {
      await loop.turn()
      await loop.letMailIn()
    }
  } catch (error) {
    // `loseDisk` puts an error of the kernel's own over that of the last save. So the mark for a save that goes on stays up instead.
    if (!isAllKept(job)) Atomics.store(w, Head.COMMITTING, Flag.UP)
    if (error instanceof MountOver) setFileState(w, error.state)
    loseDisk(w, at, owner)
    throw error
  }
}

class DiskLoop {
  private readonly calm: Calm
  private readonly sleep: DiskSleep
  /** When the browser was last asked about the file. */
  private askedAt = performance.now()
  private losses = 0
  /** When the last commit was made that a program waited for. */
  private syncedAt = 0
  /** When the last one of all was made, or this began. */
  private savedAt = performance.now()
  /** When a program last got something from the disk, or this began. */
  private readAt = performance.now()
  /** What `onUnsaved` heard last, and whether the store had failed by then. */
  private refusal: number | undefined
  private hadFailed = false
  /** When a message of the page could last be heard, or it was seen that none is due. */
  private heardAt = performance.now()
  /** Since the file was given up, programs have changed something that would be lost with this memory. So it stays until the file is back. */
  private isLate = false
  constructor(private readonly job: DiskJob) {
    const { w, disk } = job
    this.calm = new Calm(w, disk, job.mapped)
    this.sleep = job.sleep ?? ((wake, limitMs) => sleep(w, Head.DISK_WAKE, wake, limitMs))
  }
  private rest(wake: number, limitMs: number): void {
    this.tellUnsaved()
    this.sleep(wake, limitMs)
  }
  private tellUnsaved(): void {
    const { w, disk, onUnsaved } = this.job
    const refusal = disk.isRefused || this.isLate ? disk.refusal : undefined
    const hasFailed = Atomics.load(w, Head.FAILED) !== Flag.DOWN
    if (refusal === this.refusal && hasFailed === this.hadFailed) return
    this.refusal = refusal
    this.hadFailed = hasFailed
    onUnsaved?.(refusal)
  }

  async turn(): Promise<void> {
    const { w, file } = this.job
    // Read before anything is looked at, so that whatever comes after the look ends the sleep.
    const wake = Atomics.load(w, Head.DISK_WAKE)
    try {
      if (file.isLost && isStopped(w)) return await this.waitStopped(wake)
      if (file.isLost) {
        await this.openAgain()
        await this.commit()
      }
      if (!file.isLost && isInDoubt(w)) await this.workUntil(this.ask())
      // Else the next turn opens it again. Until then nothing can be read, and that is no place's fault.
      if (!file.isLost) await this.workOrLetGo(wake)
    } catch (error) {
      if (error instanceof Outdated) throw new MountOver(FileState.CHANGED, error.message)
      // The next turn opens the file again. Whoever waits goes on waiting.
      if (!(error instanceof HandleLost)) throw error
    }
    // The browser may stop a page in the middle of as many saves as it likes. The page can also go on already.
    if (file.isLost && file.wasStopped) return
    this.losses = file.isLost ? this.losses + 1 : 0
    if (this.losses > LOSSES_MOST)
      throw new MountOver(FileState.BROKEN, "the volume's file ends again and again")
  }

  /**
   * The file was closed because the browser stops the page. If the page has given its volume to others, they can have it now. Else the
   * lock stays here, and the file is opened again once the page goes on. No sync is answered before that.
   */
  private async waitStopped(wake: number): Promise<void> {
    // A shutdown requested after a resume needs its own save. This stopped file cannot have made it.
    const heard = this.hear()
    if (heard !== DiskHold.HEARD) return void (await this.wokenOrLate(wake))
    await this.stayAway(heard)
  }

  /** Until there is an answer about the room, this Worker sleeps in a way that lets it hear one. Nobody waits for it. */
  private asking: Promise<void> | undefined
  askRoom(): void {
    const { disk, file } = this.job
    disk.space.isMostOutdated = false
    const answer = file.bytesLeft?.().then((bytes) => {
      if (bytes !== undefined) disk.learnRoom(bytes)
    })
    if (!answer) return
    const asking = Promise.race([answer, after(ROOM_MS)]).then(() => {
      if (this.asking === asking) this.asking = undefined
    })
    this.asking = asking
  }

  private get isGivenUp(): boolean {
    return isLetGo(this.job.w)
  }
  private async workOrLetGo(wake: number): Promise<void> {
    if (this.isGivenUp) await this.letGo(wake)
    else await this.work(wake)
  }

  /** Do what is due, or sleep. */
  private async work(wake: number): Promise<void> {
    const { w, disk, mapped } = this.job
    if (disk.isTight && !(await this.growFirst())) return
    if (disk.space.isMostOutdated) this.askRoom()
    if (mapped?.hasUnmapped) await mapped.sweep(MAPPED_MS)
    const unsaved = isDirty(w) || disk.isGathering || mapped?.isDue === true
    // Before looking for work, so that a change after the look wakes us. With changes waiting, only a sync, a page that is
    // needed or too many changed pages should. But on a full disk the next change can give room.
    const isGathering = unsaved && !disk.retries.waitsForNews
    Atomics.store(w, Head.DISK_IDLE, isGathering ? DiskState.GATHERING : DiskState.IDLE)
    if (disk.serveLoads()) this.readAt = performance.now()
    if (Atomics.load(w, Head.LOSS) === LossState.SEEN) disk.forgetLoss()
    const left = timeLeft(w, unsaved, this.calm)
    if (left > 0 && this.isCrowded()) return disk.putDown()
    if (left > 0) return this.idle(wake, left)
    await this.commit()
    // One step for the tree on disk goes with every commit, or programs that sync without a pause would let the log grow.
    disk.step()
  }

  /** Nothing has to be saved for `leftMs`. Do something that nobody waits for, or sleep. */
  private async idle(wake: number, leftMs: number): Promise<void> {
    const { disk } = this.job
    if (disk.step()) return
    const now = performance.now()
    const calmMs = this.aheadAt() - now
    if (calmMs <= 0) return disk.flushAhead()
    const asideMs = this.asideAt() - now
    if (asideMs <= 0) return this.setAside()
    // Nobody wakes this Worker for bytes that only go into a buffer.
    const mappedMs = this.job.mapped?.hasAny ? LATEST_MS : Infinity
    return this.restInReach(wake, Math.min(leftMs, calmMs, asideMs, mappedMs))
  }
  /**
   * Work that never ends in a sleep must not keep the page's messages away: programs that sync or fill the memory as fast as this Worker
   * answers, or the tidying after them. Looks only now and then, because each look goes through the table.
   */
  async letMailIn(): Promise<void> {
    const { mail } = this.job
    if (!mail || performance.now() - this.heardAt < HEAR_EVERY_MS) return
    if (mail.isDue()) await after(0)
    this.heardAt = performance.now()
  }
  /** Sleeps. As long as the browser owes an answer or the page a message, it does so in a way that lets this Worker hear it. */
  private async restInReach(wake: number, limitMs: number): Promise<void> {
    const { asking } = this
    const { file, mail } = this.job
    // `wake` was read before this. So the page's next message ends the sleep, or keeps it from beginning.
    const heard = mail?.isDue() ? mail.heard() : undefined
    if (asking || file.looking || heard) await this.restListening(wake, limitMs, heard)
    else this.rest(wake, limitMs)
    this.heardAt = performance.now()
  }
  private async restListening(
    wake: number,
    limitMs: number,
    heard: Promise<void> | undefined,
  ): Promise<void> {
    const { asking } = this
    this.tellUnsaved()
    const ends: Promise<unknown>[] = [this.wokenOrLate(wake, limitMs, heard !== undefined)]
    // `looking` isn't waited for. Where databases always fail it stays open while programs save, and would remember each such wait.
    if (asking) ends.push(asking)
    if (heard) ends.push(heard)
    await Promise.race(ends)
  }

  /** When a flush can be made that nobody waits for yet, or never. */
  private aheadAt(): number {
    const { w, disk } = this.job
    // Whoever has just synced may do so again, and would wait for this too.
    if (disk.isShortOfFree) return this.syncedAt + QUIET_MS
    // Most tabs that open in the background are never looked at.
    const isSeen = Atomics.load(w, Head.SEEN) !== Flag.DOWN
    return isSeen && disk.isUnsettled ? this.readAt + AHEAD_AFTER_MS : Infinity
  }

  /** When room for deletions can be set aside, or never. */
  private asideAt(): number {
    const { w, disk } = this.job
    return !isHidden(w) && disk.lacksAside ? this.savedAt + ASIDE_AFTER_MS : Infinity
  }
  private async setAside(): Promise<void> {
    const { disk } = this.job
    if (disk.needsRoomAside) await this.growFirst(() => disk.growForAside())
    else disk.setAside()
  }

  /** So many pages are changed that programs would soon find none. What the disk did not take waits for the next try. */
  private isCrowded(): boolean {
    const { w, disk } = this.job
    return !disk.isRefused && w[Head.DIRTY_PAGE_COUNT]! > disk.at.pages >> 2
  }

  /**
   * Let the file grow before anything has to be written there. For a larger file WebKit asks the page, and this Worker sleeps
   * until the page has time. A page that is left has none: it waits for the last save, and this Worker would never get to that.
   * So the file grows only when the browser has just answered, which in WebKit takes the page too. False if the file has to go
   * first, or has ended.
   */
  private async growFirst(grow = () => this.job.disk.growAhead()): Promise<boolean> {
    const { file } = this.job
    // From before this question, which may stay without an answer.
    const trustedUntil = this.askedAt + ASK_EVERY_MS
    const isAnswered = await this.workUntil(this.ask(), trustedUntil)
    if (!isAnswered || this.isGivenUp || file.isLost) return false
    grow()
    return true
  }

  /**
   * Wait for the browser's answer. In WebKit it comes only when the page has time, so programs go on meanwhile. They get what
   * they read. Their syncs are saved and answered until `trustedUntil`, as long as what has changed fits into the file as it is.
   * False if the file is to be given up before the answer has come.
   */
  private async workUntil(asking: Promise<void>, trustedUntil = 0): Promise<boolean> {
    const { file } = this.job
    const answer = this.answerUnless(() => this.isGivenUp, asking)
    let isOver = false
    const over = (): void => void (isOver = true)
    const answered = answer.then(over, over)
    // Mostly it comes at once.
    await Promise.race([answered, after(LOOK_MS)])
    while (!isOver && !file.isLost) {
      const end = performance.now() + LOOK_MS
      while (performance.now() < end && !file.isLost) this.workOnce(end, trustedUntil)
      // The answer reaches this Worker only between two tasks.
      await after(0)
    }
    return answer
  }
  private workOnce(end: number, trustedUntil: number): void {
    const { w, disk, file } = this.job
    const wake = Atomics.load(w, Head.DISK_WAKE)
    Atomics.store(w, Head.DISK_IDLE, DiskState.GATHERING)
    // Without a commit, which could make the file grow.
    disk.serveLoads(false)
    const want = Atomics.load(w, Head.SYNC_WANT)
    const isAsked = want !== Atomics.load(w, Head.SYNC_DONE)
    const now = performance.now()
    if (!isAsked || now > trustedUntil || !disk.canSaveNow || isInDoubt(w))
      return this.rest(wake, Math.max(0, end - now))
    const mapped = this.mappedToSave(true)
    const saved = mapped?.saveNow(want)
    disk.save(true, true)
    this.syncedAt = this.savedAt = performance.now()
    this.tellUnsaved()
    // What did not work, or took too long, is tried again once the browser has answered. So is a save in which a doubt came.
    if (file.isLost || disk.isRefused || this.syncedAt > trustedUntil) return
    if (isInDoubt(w)) return
    const isThrough = !mapped || saved !== undefined
    // It goes on once messages and timers had their turn, which is after `end`.
    if (!isThrough) return this.rest(wake, Math.max(0, end - performance.now()))
    disk.answer(saved?.want ?? want, saved?.errno)
    this.calm.reset()
  }

  /** Mapped files with something to save. What failed waits for its next try, but not when somebody asks or when the file goes. */
  private mappedToSave(isAsked: boolean): MappedFiles | undefined {
    const { mapped } = this.job
    const isToSave = isAsked ? mapped?.isDirty : mapped?.isDue
    return isToSave ? mapped : undefined
  }

  /** The last question about the file is so old that nobody may be told of a save before the next answer. */
  private get isAnswerOld(): boolean {
    return performance.now() - this.askedAt >= ASK_EVERY_MS
  }
  /** Is the file still the site's? If not, the mount is over, unless only the handle has ended. */
  private async ask(): Promise<void> {
    const { w, file } = this.job
    const doubts = Atomics.load(w, Head.FILE_DOUBTS)
    this.askedAt = performance.now()
    const isCurrent = await file.isCurrent()
    if (isCurrent) return this.settle(doubts)
    if (!file.isLost) throw new MountOver(FileState.CLEARED, CLEARED)
  }
  private async askOnceSigned(): Promise<void> {
    await this.job.file.signComing
    await this.ask()
  }
  /** The same while the file is closed. A Worker without a file may not ask for the site's folder, so only its sign tells. */
  private async askSign(): Promise<void> {
    const { w, file } = this.job
    const doubts = Atomics.load(w, Head.FILE_DOUBTS)
    if (!(await file.isSiteKept())) throw new MountOver(FileState.CLEARED, CLEARED)
    this.settle(doubts)
  }
  /** Whatever came after the question still needs an answer. */
  private settle(doubts: number): void {
    Atomics.store(this.job.w, Head.DOUBTS_SETTLED, doubts)
  }

  /**
   * Save and answer. When it is time to ask about the file, that happens while the disk is at work, and the answer comes after it.
   * Nobody hears that something is saved on an answer about the file that is older than `ASK_EVERY_MS`, or than a doubt.
   * Only when the file is given up, also if that happens meanwhile, nobody waits for the browser: a page that is left waits for
   * this save, and WebKit answers a Worker only while its page is not busy. It then stops the Worker, which would keep the file.
   */
  private async commit(isLast = false): Promise<void> {
    const { w, disk, file } = this.job
    const want = Atomics.load(w, Head.SYNC_WANT)
    const isSync = want !== Atomics.load(w, Head.SYNC_DONE)
    // After `want`, so whoever has asked by then has its mapped bytes in this save.
    const mapped = this.mappedToSave(isSync || isLast)
    // Without any, and in a last save, nothing may come before the save itself: the page can end at any moment.
    const isWaiting = mapped !== undefined && !isLast
    const saved = isWaiting ? await mapped.save(want, MAPPED_MS) : mapped?.saveNow(want, isLast)
    const isThrough = !mapped || saved !== undefined
    const early = isLast || !this.isAnswerOld ? undefined : this.ask()
    // If saving throws, that is the error that counts.
    early?.catch(() => undefined)
    disk.save(isSync, isLast)
    this.savedAt = performance.now()
    if (isSync) this.syncedAt = this.savedAt
    // Before anything else: the page may end while the browser is asked.
    this.tellUnsaved()
    // A save can take so long that whoever waits for it needs a newer answer.
    const asking = isSync && !isLast && this.isAnswerOld ? this.ask() : early
    if (asking) await this.workUntil(asking)
    // When WebKit's network process has restarted, a Worker that slept meanwhile hears that the quota is used up. It has to
    // go back to its event loop to hear the truth. So no program is told of a full disk before that. If the file has to go
    // first, whoever waits goes on waiting until it is back.
    const isSure =
      !disk.isRefusing || file.isLost || (!isLast && (await this.workUntil(this.ask())))
    if (file.isLost || (!isSure && disk.isRefused) || isInDoubt(w)) return
    // Not all is saved yet, so whoever waits goes on waiting for the next turn.
    if (!isThrough) return
    disk.answer(saved?.want ?? want, saved?.errno)
    this.calm.reset()
  }

  /** Wait for the browser, but not once `isOver`. False if it has not answered by then. */
  private async answerUnless(isOver: () => boolean, asking: Promise<void>): Promise<boolean> {
    const over = Promise.withResolvers<boolean>()
    const looks = setInterval(() => {
      if (isOver()) over.resolve(false)
    }, LOOK_MS)
    try {
      return await Promise.race([asking.then(() => true), over.promise])
    } finally {
      clearInterval(looks)
    }
  }

  /** The page ends and has time, and the store is well. */
  private get hasTime(): boolean {
    const { w } = this.job
    return isOnceSaved(w) && Atomics.load(w, Head.FAILED) === Flag.DOWN
  }
  /** Not all that programs have changed is on the disk. */
  private get hasMore(): boolean {
    return hasUnsaved(this.job) || this.job.mapped?.isSaving === true
  }
  /** And it makes sense to try that at once. */
  private get canSaveMore(): boolean {
    if (this.job.disk.isRefused) return false
    return hasUnsavedInFiles(this.job) || this.job.mapped?.isDue === true
  }
  /** Something was changed during the last save, and the disk took that one quickly. */
  private isWorthAnother(began: number): boolean {
    const isQuick = performance.now() - began < SAVE_AGAIN_WITHIN_MS
    return isQuick && this.canSaveMore
  }
  /** How the page had given up the file when this Worker last heard of it. */
  private heardAs: DiskHold = DiskHold.KEEP
  /**
   * A page can come back and be left again during a single save, and then this Worker never sees it in between. So only this tells
   * one time from the next: `HEARD` is what this Worker has made of the same time, and a page that ends says that only once.
   * Answers which request the next save covers, or nothing if the page has taken the volume back.
   */
  private hear(): Heard | undefined {
    const hold = hearLetGo(this.job.w)
    if (hold === DiskHold.KEEP) return undefined
    if (hold !== this.heardAs) this.job.disk.leftAnew()
    const heard = hold === DiskHold.ONCE_SAVED ? DiskHold.ONCE_SAVED : DiskHold.HEARD
    this.heardAs = heard
    return heard
  }
  /**
   * Save, close the file, and wait until somebody wants it back. Then go on, but only if it is as it was. The file goes also when
   * the disk did not take the last save: another tab may be the one in which somebody makes room.
   */
  private async letGo(wake: number): Promise<void> {
    const { w, file, mapped } = this.job
    const heard = this.hear()
    if (heard === undefined) return
    const began = performance.now()
    await this.commit(true)
    if (file.isLost) return
    if (this.hasTime && (isInDoubt(w) || this.hasMore)) {
      // No save counts before it is known what a doubt meant. The disk has it by now, because the page may end this Worker first.
      if (isInDoubt(w)) return void (await this.answerUnless(() => !this.hasTime, this.ask()))
      // What was only changed during this save goes into another one at once, and so do mapped bytes that found no room in this one.
      if (this.canSaveMore) return void (await mapped?.settle(MAPPED_MS))
      // The disk may soon take what it has refused.
      this.tellUnsaved()
      await this.wokenOrLate(wake)
      return
    }
    // Only a saved file can wait for the sign. A clear can trap this Worker in close, and then only the page can notice it.
    if (file.signComing && this.hasTime)
      return void (await this.answerUnless(() => !this.hasTime, this.askOnceSigned()))
    // A page that is left lets go once more for that.
    if (!isHeard(w, heard)) return
    // One that says nothing more gets one more save, and never a third one: a program may go on writing for ever, and others wait for
    // the file. But a save of mapped files has an end, so what has begun goes on.
    while (this.isWorthAnother(began)) {
      await mapped?.settle(LOOK_MS)
      // Meanwhile the page can have come back, and even be left once more. Then the next turn begins from the start.
      if (!isHeard(w, heard)) return
      await this.commit(true)
      if (file.isLost || !isHeard(w, heard) || !mapped?.isSaving) break
    }
    if (file.isLost || !isHeard(w, heard)) return
    await this.stayAway(heard)
  }
  /** Closes the file and gives the lock back until the page wants both. */
  private async stayAway(heard: Heard): Promise<void> {
    const { w, disk, file, giveLockBack } = this.job
    // WebKit closes it only when the page has time, and a page that is left has none before it knows this.
    setFileState(w, FileState.CLOSING)
    // Said first, looked second. A page that wants the file back asks for it first and looks second. So either it sees that it has
    // to wait, or this Worker sees that the file has to stay.
    if (!isHeard(w, heard)) return setFileState(w, FileState.OPEN)
    file.close()
    await giveLockBack()
    setFileState(w, FileState.CLOSED)
    do await this.untilWanted()
    while (!(await this.takeFileBack()))
    Atomics.store(w, Head.DISK_IDLE, DiskState.AWAKE)
    // What the disk did not take before is tried at once, not only when the next try would be due.
    if (disk.isRefused) await this.commit()
  }
  private async untilWanted(): Promise<void> {
    const { w } = this.job
    for (;;) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      if (!this.isGivenUp) return
      this.answerForGood()
      this.listenForChange()
      // Firefox finishes a clear only when each Worker that has used the site's folder has answered it, with or without an open file.
      if (isInDoubt(w)) await this.askSign()
      else await this.restInReach(wake, this.untilToldMs)
    }
  }
  /** Nobody wakes this Worker for bytes that only go into a buffer, and somebody has to hear of the first ones. */
  private get untilToldMs(): number {
    const { mapped, onUnsaved } = this.job
    const isToTell = onUnsaved !== undefined && this.refusal === undefined
    return isToTell && mapped?.hasAny ? LATEST_MS : Infinity
  }
  /** A store that has failed saves nothing any more. Who asks hears that now, and not only when somebody looks at the page again. */
  private answerForGood(): void {
    const { w, disk } = this.job
    const want = Atomics.load(w, Head.SYNC_WANT)
    if (Atomics.load(w, Head.FAILED) === Flag.DOWN || want === Atomics.load(w, Head.SYNC_DONE))
      return
    disk.answer(want)
  }
  /**
   * The first change that would be lost with this memory wakes this Worker, because somebody has to hear of it. No later one does.
   * Nobody may be changing anything meanwhile, because in the middle of that first change the answer can still be no.
   *
   * Whoever hears of it asks the same question once, but later and without the lock. By then programs may be in the middle of other
   * changes. The answer stays yes at each step of those, see `hasUnsaved`.
   *
   * `looksAgain`: soon, and without being woken. Then a file without a name, which a program may change all the time, wakes this Worker
   * only once.
   */
  private listenForChange(looksAgain = false): void {
    if (this.isLate) return
    const { w, disk } = this.job
    this.isLate = disk.locked(() => {
      const isLate = hasUnsaved(this.job)
      const isAwake = isLate || (looksAgain && isDirty(w))
      Atomics.store(w, Head.DISK_IDLE, isAwake ? DiskState.AWAKE : DiskState.IDLE)
      return isLate
    })
  }
  /**
   * False if the file is given up once more before it is open. Then this Worker leaves the line, or gives the lock back. The browser
   * may stop it at any moment, and would still give it the lock when its turn comes. Then nobody else could have the volume.
   */
  private async takeFileBack(): Promise<boolean> {
    const { w } = this.job
    const over = new AbortController()
    // Said first, looked second, as in `letGo`: a page that is left waits for this Worker only if it sees this.
    setFileState(w, FileState.RETURNING)
    const opening = this.isGivenUp ? undefined : this.openInLine(over.signal)
    const isThere = opening && (await this.unlessLetGo(opening))
    const found = isThere ?? (await this.leaveLine(over, opening))
    if (found === undefined) return false
    this.goOn(found)
    return true
  }
  /** Whether the file is still there, once it is open. Undefined if it was given up before, and then the lock is free again. */
  private async openInLine(signal: AbortSignal): Promise<boolean | undefined> {
    const { file, takeLock, giveLockBack } = this.job
    await takeLock(signal)
    try {
      // The browser can keep the file for a while from whoever has the lock: it has just ended the Worker that had it open.
      if (!this.isGivenUp) return await file.reopen(signal)
    } catch (error) {
      await giveLockBack()
      throw error
    }
    await giveLockBack()
    return undefined
  }
  /**
   * What `opening` answers, but undefined as soon as the file is given up. The lock can take as long as somebody looks at another
   * tab. Meanwhile programs go on, and the page can end at any moment.
   */
  private async unlessLetGo(opening: Promise<boolean | undefined>): Promise<boolean | undefined> {
    const { w } = this.job
    let isOver = false
    // Each turn waits for one of its own. `opening` would remember every turn that has waited for it, for as long as it stays open.
    let turn = Promise.withResolvers<void>()
    const over = (): void => {
      isOver = true
      turn.resolve()
    }
    opening.then(over, over)
    while (!isOver) {
      const wake = Atomics.load(w, Head.DISK_WAKE)
      if (this.isGivenUp) return undefined
      this.answerForGood()
      this.listenForChange(true)
      this.tellUnsaved()
      await Promise.race([turn.promise, this.wokenOrLate(wake, LOOK_IN_LINE_MS)])
      turn = Promise.withResolvers()
      // Programs that sync again as soon as they hear of the error would keep this going without a wait.
      await this.letMailIn()
    }
    return opening
  }
  /** The file may have opened in the same moment. Then the next turn saves and closes it. Otherwise undefined. */
  private async leaveLine(
    over: AbortController,
    opening: Promise<boolean | undefined> | undefined,
  ): Promise<boolean | undefined> {
    over.abort()
    // Why it did not open is told when somebody wants the file again.
    const isOut = opening?.catch(() => undefined)
    // WebKit answers only when the page has time, and a page that is left has none before it knows this.
    const isThere = await Promise.race([isOut, after(LOOK_MS)])
    if (isThere !== undefined) return isThere
    setFileState(this.job.w, FileState.LEAVING)
    const isInTime = await isOut
    if (isInTime === undefined) setFileState(this.job.w, FileState.CLOSED)
    return isInTime
  }
  /**
   * Like a sleep, but the browser's answers and the page's messages reach this Worker. While the file is away, they do so also when there
   * is nothing to wait for: a program that syncs again right after each error could keep them out for as long as it runs. With an open
   * file its sleep has no such turns either, and whoever has just woken this Worker would wait for one. `isMailDue`: then it goes to its
   * event loop once also with an open file, or programs that go on asking could keep a message away for ever.
   */
  private async wokenOrLate(
    wake: number,
    mostMs = LOOK_FOR_CHANGES_MS,
    isMailDue = false,
  ): Promise<false> {
    const { w } = this.job
    const limitMs = Math.min(mostMs, LOOK_FOR_CHANGES_MS)
    const woken = Atomics.waitAsync(w, Head.DISK_WAKE, wake, limitMs)
    if (woken.async) await within(limitMs, woken.value)
    else if (isMailDue || fileState(w) !== FileState.OPEN) await nextTurn()
    return false
  }

  private async openAgain(): Promise<void> {
    this.goOn(await this.job.file.reopen())
  }
  /** The file is open again, unless it is not there any more. */
  private goOn(isThere: boolean): void {
    const { w, disk } = this.job
    if (!isThere) throw new MountOver(FileState.CLEARED, "the volume is not there any more")
    if (!disk.isStillMine())
      throw new MountOver(
        FileState.CHANGED,
        "somebody else has written to this volume, or a root record is there in part",
      )
    // The browser has just answered, and a save may come right after this.
    if (disk.isTight) disk.growAhead()
    this.askRoom()
    // Here, because the file may have ended while it was taken back, and then the next turn opens it.
    setFileState(w, FileState.OPEN)
    this.isLate = false
  }
}

const after = (ms: number): Promise<undefined> =>
  new Promise((resolve) => setTimeout(resolve, ms, undefined))

/** Milliseconds until a commit is due. */
function timeLeft(w: Int32Array, unsaved: boolean, calm: Calm): number {
  if (Atomics.load(w, Head.SYNC_WANT) !== Atomics.load(w, Head.SYNC_DONE)) return 0
  return calm.left(unsaved || isDirty(w))
}

/** Tells how long the disk may still be left alone. */
class Calm {
  /** When the first of them was seen, or 0. */
  private first = 0
  private since = 0
  private changes = 0
  constructor(
    private readonly w: Int32Array,
    private readonly disk: SharedDisk,
    private readonly mapped: MappedFiles | undefined,
  ) {}

  reset(): void {
    this.first = 0
  }

  left(dirty: boolean): number {
    if (this.w[Head.FAILED] !== 0) return Infinity
    const { retries, isRefusing, isRefused } = this.disk
    const now = performance.now()
    const retry = isRefusing ? retries.at - now : Infinity
    // What the disk did not take waits for the next try, and everything after it too, unless that can give a full disk room.
    if (!dirty || (isRefused && !retries.hasNews)) {
      this.first = 0
      return retry
    }
    const changes = Atomics.load(this.w, Head.CHANGES) + (this.mapped?.changes ?? 0)
    if (this.first === 0 || changes !== this.changes) this.since = now
    if (this.first === 0) this.first = now
    this.changes = changes
    const calmAt = Math.min(this.since + QUIET_MS, this.first + LATEST_MS)
    return Math.min(retry, Math.max(calmAt, retries.restUntil) - now)
  }
}

/** What a store in a Worker of its own needs as its `loader`. */
export const loaderFor = (w: Int32Array, owner: number): PageLoader => ({
  load: (ino, first, count) => askLoad(w, owner, ino, first, count),
  names: (directory) => askLoad(w, owner, directory, LOAD_NAMES, 0),
  room: (pages) => askLoad(w, owner, 0, LOAD_ROOM, pages),
})

/** Worker `owner`'s side of `serveLoads`: note what is needed and stop this Worker until it is there. */
export function askLoad(
  w: Int32Array,
  owner: number,
  ino: number,
  first: number,
  count: number,
  wait = (at: number) => sleep(w, at, LoadState.ASKED),
): number {
  return ask(w, owner, ino, first, count, wait)
}
/** For the tests' main thread, which engines do not let wait. */
export function askLoadSpinning(
  w: Int32Array,
  owner: number,
  ino: number,
  first: number,
  count: number,
): number {
  const limit = performance.now() + PAGE_LIMIT_MS
  return ask(w, owner, ino, first, count, () => {
    if (performance.now() > limit)
      throw new Error(`the disk Worker did not bring page ${first} of row ${ino}`)
  })
}
function ask(
  w: Int32Array,
  owner: number,
  ino: number,
  first: number,
  count: number,
  wait: (state: number) => void,
): number {
  const at = Head.LOADS + owner * LoadField.WORDS
  const state = at + LoadField.STATE
  // The last Worker with this number may have died waiting. Its answer is written before ours is asked for.
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  w[at + LoadField.INODE] = ino
  w[at + LoadField.FIRST] = first
  w[at + LoadField.COUNT] = count
  Atomics.store(w, state, LoadState.ASKED)
  // Asked first, looked second. Whoever finds the disk Worker gone looks in the other order, so one of us sees the other.
  if (Atomics.load(w, Head.DISK_GONE) !== Flag.DOWN) {
    Atomics.store(w, state, LoadState.NONE)
    return -Errno.IO
  }
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
  while (Atomics.load(w, state) === LoadState.ASKED) wait(state)
  return w[at + LoadField.ERRNO]!
}
