import { FileType } from "../store.ts"
import { DentryField as D, DentryFlag, END, fileAt, Head, INLINE_NAME_WORDS, InodeField as I, type Layout, NAME_LENGTH, NO_CUT, ON_DISK, OverflowField as O, PageField as P, PageState } from "./layout.ts"
import { putEntry, putInode, putSource, putText, Record, Words } from "./records.ts"

/** A changed page that has to be copied to disk. */
export interface Copy { readonly page: number; readonly file: number; readonly index: number }
/** Whoever has to know which inodes are saved. Called with the lock held. */
export interface Witness {
  saved(row: number): void
  dropped(file: number): void
}
export type Locked = <T>(work: () => T) => T

/** Put a page back on the free list. With the lock held. */
export function freePage(w: Int32Array, r: number, page: number): void {
  w[r + P.STATE] = 0
  w[r + P.PLACE] = 0
  w[r + P.NEXT] = w[Head.PAGE_FREE]!
  w[Head.PAGE_FREE] = page
  w[Head.PAGES_LEFT]!++
}

/** Put a slot of the names' table back on its free list. With the lock held. */
export function freeSlot(w: Int32Array, at: Layout, slot: number): void {
  const r = at.dentry + slot * D.WORDS
  Atomics.store(w, r + D.PARENT, 0)
  Atomics.store(w, r + D.NEXT, w[Head.DENTRY_FREE]!)
  w[Head.DENTRY_FREE] = slot
}

/**
 * What programs have changed in memory since the last commit. Taking it holds the lock only to make the lists of it.
 * Pages it still has to copy are frozen, and a program that changes one meanwhile gets a new page. Changes made here are
 * not in the undo log: if this Worker dies, the volume ends.
 */
export class Changes {
  private readonly f: Float64Array
  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    private readonly locked: Locked,
    private readonly witness: Witness,
  ) {
    this.f = new Float64Array(w.buffer, w.byteOffset)
  }

  private readonly removed = new Words()
  private readonly made = new Words()
  private readonly named = new Words()
  /** Take everything that changed off the lists, as records and pages. The pages stay as they are until they are copied. */
  take(): { records: Int32Array[]; copies: Copy[] } {
    const w = this.w
    const copies = this.locked(() => {
      const dirty = w[Head.DIRTY_INODES] !== END || w[Head.DIRTY_DENTRIES] !== END || w[Head.DIRTY_PAGES] !== END
      if (!dirty) return []
      Atomics.store(w, Head.COMMITTING, 1)
      this.takeDentries()
      this.takeInodes()
      return this.takePages()
    })
    const records = [this.removed, this.made, this.named].filter((words) => words.used > 0).map((words) => words.taken())
    return { records, copies }
  }

  private takeInodes(): void {
    const w = this.w
    let ino = w[Head.DIRTY_INODES]!
    while (ino !== END) {
      const r = this.at.inode + ino * I.WORDS
      const next = w[r + I.DIRTY]!
      w[r + I.DIRTY] = 0
      if (w[r + I.MODE] !== 0) this.keepInode(ino, r)
      else this.dropInode(ino, r)
      w[r + I.CUT] = NO_CUT
      ino = next
    }
    w[Head.DIRTY_INODES] = END
  }
  /** A file that is open without a name stays on disk until it is closed. */
  private keepInode(ino: number, r: number): void {
    putInode(this.made, this.w, this.f, this.at, ino, this.w[r + I.CUT]!)
    const type = this.w[r + I.MODE]! >>> 16
    if (type === FileType.LINK) putText(this.named, this.w, this.f, this.at, ino)
    if (type === FileType.FILE && this.w[r + I.AUX] !== 0) putSource(this.named, this.w, this.at, ino)
    this.w[r + I.FILE]! |= ON_DISK
    this.witness.saved(ino)
  }
  private dropInode(ino: number, r: number): void {
    const w = this.w
    const file = fileAt(w, this.at, ino)
    if ((w[r + I.FILE]! & ON_DISK) !== 0) this.removed.push(Record.DROP, file)
    this.witness.dropped(file)
    w[r + I.DIRTY] = w[Head.INODE_FREE]!
    w[Head.INODE_FREE] = ino
  }

  private takeDentries(): void {
    const w = this.w
    let d = w[Head.DIRTY_DENTRIES]!
    while (d !== END) {
      const r = this.at.dentry + d * D.WORDS
      const next = w[r + D.DIRTY]!
      const flags = w[r + D.LENGTH]!
      w[r + D.DIRTY] = 0
      if ((flags & DentryFlag.GONE) === 0) {
        putEntry(this.named, w, this.at, d)
        w[r + D.LENGTH] = flags | DentryFlag.SAVED
      } else {
        if ((flags & DentryFlag.SAVED) !== 0) this.removed.push(Record.UNENTRY, fileAt(w, this.at, w[r + D.PARENT]!), w[r + D.COOKIE]!)
        this.freeDentry(d, r)
      }
      d = next
    }
    w[Head.DIRTY_DENTRIES] = END
  }

  private freeDentry(d: number, r: number): void {
    const w = this.w
    const long = (w[r + D.LENGTH]! & NAME_LENGTH) > INLINE_NAME_WORDS * 4
    for (let slot = long ? w[r + D.NAME]! : 0; slot !== 0; ) {
      const next = w[this.at.dentry + slot * D.WORDS + O.NEXT]!
      freeSlot(w, this.at, slot)
      slot = next
    }
    freeSlot(w, this.at, d)
  }

  private takePages(): Copy[] {
    const w = this.w
    const copies: Copy[] = []
    let page = w[Head.DIRTY_PAGES]!
    while (page !== END) {
      const r = this.at.pageTable + page * P.WORDS
      const next = w[r + P.NEXT]!
      const state = w[r + P.STATE]!
      if ((state & PageState.DROPPED) !== 0) freePage(w, r, page)
      else if ((state & PageState.HELD) !== 0) w[r + P.STATE] = PageState.HELD
      else {
        w[r + P.STATE] = PageState.FROZEN
        copies.push({ page, file: fileAt(w, this.at, w[r + P.INODE]!), index: w[r + P.INDEX]! })
      }
      page = next
    }
    w[Head.DIRTY_PAGES] = END
    // The disk Worker counts them only once they are written. Until then nobody else gets their room.
    Atomics.sub(w, Head.DISK_FREE, w[Head.DIRTY_PAGE_COUNT]!)
    w[Head.DIRTY_PAGE_COUNT] = 0
    w[Head.PAGE_AGAIN] = 0
    // The list is newest first. Turned round, what was written in a row gets blocks in a row.
    return copies.reverse()
  }

  /** The copies are written: programs may change these pages in place again, and they may leave memory. */
  thaw(copies: readonly Copy[], blocks: Int32Array): void {
    const w = this.w
    this.locked(() => {
      for (const [i, { page }] of copies.entries()) {
        const r = this.at.pageTable + page * P.WORDS
        if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) {
          freePage(w, r, page)
          continue
        }
        w[r + P.STATE] = 0
        w[r + P.PLACE] = blocks[i]!
      }
    })
  }

  /** The copies could not be written: these pages count as changed again. */
  putBack(copies: readonly Copy[]): void {
    const w = this.w
    this.locked(() => {
      for (const { page } of copies) {
        const r = this.at.pageTable + page * P.WORDS
        if ((w[r + P.STATE]! & PageState.DROPPED) !== 0) {
          freePage(w, r, page)
          continue
        }
        w[r + P.STATE] = PageState.DIRTY
        w[r + P.NEXT] = w[Head.DIRTY_PAGES]!
        w[Head.DIRTY_PAGES] = page
        w[Head.DIRTY_PAGE_COUNT]!++
      }
    })
  }
}
