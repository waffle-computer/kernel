/** What a tab has only in its memory, and how the person hears of it when that memory goes. */
import { Flag, NO_ERROR } from "../../store/disk/head-values.ts"
import { Head, isDirty, isSaved, StoreErrno } from "../core.ts"

const hasUnsaved = (w: Int32Array): boolean =>
  isDirty(w) || Atomics.load(w, Head.COMMITTING) !== Flag.DOWN
/** The store has failed. What is in memory can still be read, but nothing will be saved any more. */
export const isOver = (w: Int32Array): boolean => Atomics.load(w, Head.FAILED) !== Flag.DOWN

/**
 * To be put behind the reason why a system ends. `refusal` is what the disk Worker said last: the error of a disk that did not
 * take the changes, or 0. The store cannot be asked for it later, because a mount that is over puts an error of its own there.
 */
function lossOf(w: Int32Array, refusal: number): string {
  if (refusal === StoreErrno.NOSPC)
    return ". The last changes in this tab were not saved, because the disk was full"
  if (refusal !== NO_ERROR)
    return ". The last changes in this tab were not saved, because the disk did not take them"
  return hasUnsaved(w) ? ". What this tab had not saved yet is lost" : ""
}

/** Where notes are kept: `sessionStorage`, which belongs to one tab and outlives its pages. */
export type NoteStore = Pick<Storage, "getItem" | "setItem" | "removeItem">

/**
 * What a tab would lose, or has lost, for the person who uses it. A page that is loaded again, or that a phone ends while it is
 * hidden, can't say it any more. So as long as there is something to say, a note lies there for the next page in this tab.
 */
export class Losses {
  private readonly note: string
  /** The store of the system that runs. */
  private w: Int32Array | undefined
  /** What stands in the way of saving the last changes: the error of the disk, or 0 when the file was given up before them. */
  private refusal: number | undefined
  /** What went while nobody was looking. */
  private unseen = ""
  /** Something of that was this page's own, and not what the page before has left. */
  private hasLost = false

  constructor(
    private readonly store: NoteStore,
    volume: string,
  ) {
    this.note = `unsaved in ${volume}`
  }
  private keepNote(): void {
    const loss = this.unseen + (this.w && this.refusal !== undefined ? this.now(this.w) : "")
    try {
      if (loss === "") this.store.removeItem(this.note)
      else this.store.setItem(this.note, loss)
    } catch (error) {
      // The browser has no room for it. Whoever leaves a note has more to do, and this page can still tell it.
      console.error(error)
    }
  }
  private now(w: Int32Array): string {
    return lossOf(w, this.refusal ?? 0)
  }
  /** What the last page in this tab has left. It stays there until somebody looks. */
  take(): string {
    this.unseen = this.store.getItem(this.note) ?? ""
    return this.unseen
  }

  /** A disk Worker has mounted the volume. Whatever it said before was about another system. */
  mounted(): void {
    this.refusal = undefined
  }
  begin(w: Int32Array): void {
    this.w = w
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
    const { w } = this
    if (!w) return !this.hasLost
    if (isSaved(w)) {
      // The disk may have refused it before, and the note still says so.
      this.hear(undefined)
      return !this.hasLost
    }
    // A mount that is over has put an error of its own there.
    const isMounted = Atomics.load(w, Head.DISK_GONE) === Flag.DOWN
    this.hear(isMounted ? Atomics.load(w, Head.SYNC_ERRNO) : (this.refusal ?? NO_ERROR))
    return !this.hasLost && this.now(w) === ""
  }
  /** The tab is closed, and its programs have ended. The same answer. From here on the note belongs to the next tab of this page. */
  close(): boolean {
    const isAllSaved = this.left()
    this.end(false)
    return isAllSaved
  }
  /** The system ends. Answers what goes with it. */
  end(isSeen: boolean): string {
    const loss = this.w ? this.now(this.w) : ""
    if (!isSeen && loss !== "") {
      this.unseen += loss
      this.hasLost = true
    }
    this.forget()
    return loss
  }
  /** The site's data was cleared, so everything is gone, and only a refused save is worth a word. */
  endCleared(): string {
    const loss = this.w ? this.now(this.w) : ""
    const isRefused = (this.refusal ?? NO_ERROR) !== NO_ERROR
    if (loss !== "") this.hasLost = true
    this.forget()
    return isRefused ? loss : ""
  }
  private forget(): void {
    this.w = undefined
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
