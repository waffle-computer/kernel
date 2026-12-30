/** What a tab has only in its memory, and how the person hears of it when that memory goes. */
import { Flag, NO_ERROR } from "../../store/disk/head-values.ts"
import { hasUnsaved, isAllKept, type StoreWords } from "../../store/disk/unsaved.ts"
import { Head } from "../tables/store.ts"
import { Errno as StoreErrno } from "../tables/files.ts"

/**
 * Why the disk did not take the last changes, or 0. `SYNC_ERRNO` says it only if a sync waited for that save. `FULL` always does,
 * but it is also there when a full disk has taken everything.
 */
function refusalOf(w: Int32Array): number {
  const errno = Atomics.load(w, Head.SYNC_ERRNO)
  if (errno !== NO_ERROR || Atomics.load(w, Head.COMMITTING) === Flag.DOWN) return errno
  return Atomics.load(w, Head.FULL)
}
/** The store has failed. What is in memory can still be read, but nothing will be saved any more. */
export const isOver = (w: Int32Array): boolean => Atomics.load(w, Head.FAILED) !== Flag.DOWN

/**
 * To be put behind the reason why a system ends. `refusal` is what the disk Worker said last: the error of a disk that did not
 * take the changes, or 0. The store cannot be asked for it later, because a mount that is over puts an error of its own there.
 */
function lossOf(store: StoreWords, refusal: number): string {
  if (refusal === StoreErrno.NOSPC)
    return ". The last changes in this tab were not saved, because the disk was full"
  if (refusal !== NO_ERROR)
    return ". The last changes in this tab were not saved, because the disk did not take them"
  return hasUnsaved(store) ? ". What this tab had not saved yet is lost" : ""
}

/** Where notes are kept: `sessionStorage`, which belongs to one tab and outlives its pages. */
export type NoteStore = Pick<Storage, "getItem" | "setItem" | "removeItem">

/**
 * What a tab would lose, or has lost, for the person who uses it. A page that is loaded again, or that a phone ends while it is
 * hidden, can't say it any more. So as long as there is something to say, a note lies there for the next page in this tab.
 */
export class Losses {
  private readonly note: string
  /** What this tab has put there last, or has found there. */
  private noted = ""
  /** The store of the system that runs. */
  private words: StoreWords | undefined
  /** What stands in the way of saving the last changes: the error of the disk, or 0 when the file was given up before them. */
  private refusal: number | undefined
  /** What went while nobody was looking. */
  private unseen = ""
  /** Something of that was this page's own, and not what the page before has left. */
  private hasLost = false
  /** The store of a system that was told to end, when nothing was unsaved in it. */
  private ending: StoreWords | undefined
  private isCleared = false

  constructor(
    private readonly store: NoteStore,
    volume: string,
  ) {
    this.note = `unsaved in ${volume}`
  }
  private keepNote(): void {
    const loss =
      this.unseen + (this.words && this.refusal !== undefined ? this.now(this.words) : "")
    try {
      if (loss !== "") this.store.setItem(this.note, loss)
      // Any other is of the next tab in this page, which may begin before this one has ended.
      else if (this.store.getItem(this.note) === this.noted) this.store.removeItem(this.note)
      this.noted = loss
    } catch (error) {
      // The browser has no room for it. Whoever leaves a note has more to do, and this page can still tell it.
      console.error(error)
    }
  }
  private now(words: StoreWords): string {
    return lossOf(words, this.refusal ?? NO_ERROR)
  }
  /** What the last page in this tab has left. It stays there until somebody looks. */
  take(): string {
    this.unseen = this.noted = this.store.getItem(this.note) ?? ""
    return this.unseen
  }

  /** A disk Worker has mounted the volume. Whatever it said before was about another system. */
  mounted(): void {
    this.refusal = undefined
  }
  begin(words: StoreWords): void {
    this.words = words
    this.keepNote()
  }
  hear(refusal: number | undefined): void {
    this.refusal = refusal
    this.keepNote()
  }
  /**
   * The page is left, and may not hear the disk Worker any more. Answers whether everything is saved, also of a system that has
   * ended since somebody looked last.
   */
  left(): boolean {
    const { words } = this
    if (!words) return !this.hasLost
    if (isAllKept(words)) {
      // The disk may have refused it before, and the note still says so.
      this.hear(undefined)
      return !this.hasLost
    }
    // A mount that is over has put an error of its own there.
    const isMounted = Atomics.load(words.w, Head.DISK_GONE) === Flag.DOWN
    this.hear(isMounted ? refusalOf(words.w) : (this.refusal ?? NO_ERROR))
    return !this.hasLost && this.now(words) === ""
  }
  /** The tab is closed, and its programs have ended. The same answer. From here on the note belongs to the next tab of this page. */
  close(): boolean {
    const isAllSaved = this.left()
    this.end(false)
    this.ended(false)
    return isAllSaved
  }
  /** The system is told to end. Answers what goes with it. Until it has ended, `late` can find more. */
  end(isSeen: boolean): string {
    const loss = this.words ? this.now(this.words) : ""
    this.ending = loss === "" ? this.words : undefined
    this.lose(loss, isSeen)
    this.forget()
    return loss
  }
  /**
   * A program in the middle of a call finishes it before it ends, and hears that it has worked. Answers what was changed that
   * way since `end`, once.
   */
  late(isSeen: boolean): string {
    const loss = this.ending ? lossOf(this.ending, NO_ERROR) : ""
    if (loss === "") return ""
    this.ending = undefined
    this.lose(loss, isSeen)
    this.keepNote()
    return this.isCleared ? "" : loss
  }
  /** The system has ended, and nothing can change its store any more. Answers what `late` does. */
  ended(isSeen: boolean): string {
    const loss = this.late(isSeen)
    this.ending = undefined
    return loss
  }
  private lose(loss: string, isSeen: boolean): void {
    if (loss === "" || (isSeen && !this.isCleared)) return
    this.hasLost = true
    if (!this.isCleared) this.unseen += loss
  }
  /** The site's data was cleared, so everything is gone, and only a refused save is worth a word. */
  endCleared(): string {
    const isRefused = (this.refusal ?? NO_ERROR) !== NO_ERROR
    this.isCleared = true
    const loss = this.end(false)
    return isRefused ? loss : ""
  }
  private forget(): void {
    this.words = undefined
    this.refusal = undefined
    this.keepNote()
  }
  /** Somebody looks at this tab, and can read what it says. */
  seen(): void {
    this.unseen = ""
    this.hasLost = false
    this.keepNote()
  }
}
