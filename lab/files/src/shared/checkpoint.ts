import { FileType, ROOT_INO } from "../store.ts"
import { DentryField as D, DentryFlag, FIRST_VOLUME, Head, InodeField as I, type Layout, NO_CUT, PAGE_WORDS } from "./layout.ts"
import { volumeIn } from "./mounts.ts"
import type { Places } from "./places.ts"
import { PlacedRun, putEntry, putInode, putText, Record, Words } from "./records.ts"
import type { SegmentLog } from "./segment-log.ts"

/** Entries looked at with the lock held. This bounds how long a program can be kept from changing something. */
const FILES_AT_ONCE = 256
const NAMES_AT_ONCE = 512

/**
 * Writes all names and metadata to a new log, a few at a time, while programs go on. Each step takes the state of that
 * moment, saved or not. Two things make the result right in the end: every commit meanwhile goes to both logs, and what
 * is copied here counts as saved, so that a later commit also says when it goes away.
 */
export class Checkpoint {
  private file = ROOT_INO
  private name = 1
  private readonly out = new Words()
  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    private readonly places: Places,
    readonly log: SegmentLog,
    private readonly locked: (work: () => void) => void,
  ) {}

  /** True once everything has been copied. */
  step(): boolean {
    if (this.file < this.w[Head.INODE_HIGH]!) this.copyFiles()
    else if (this.name < this.w[Head.DENTRY_HIGH]!) this.copyNames()
    else return true
    if (this.out.used > 0) this.log.append([this.out.taken()])
    return false
  }

  private copyFiles(): void {
    const first = this.file
    this.locked(() => {
      const end = Math.min(this.w[Head.INODE_HIGH]!, first + FILES_AT_ONCE)
      while (this.file < end) this.copyFile(this.file++)
    })
    // Where contents are is only known here, and only as of the last commit. The next one says what has changed since.
    const placed = new PlacedRun(this.out, Record.PLACED)
    for (let ino = first; ino < this.file; ino++) {
      if (this.isNamed(ino)) this.places.each(ino, (index, block, sum) => placed.add(ino, index, block, sum))
    }
  }

  private isNamed(ino: number): boolean {
    const r = this.at.inode + ino * I.WORDS
    return this.w[r + I.MODE] !== 0 && this.w[r + I.SAVED] === 1
  }

  private copyFile(ino: number): void {
    const w = this.w
    const r = this.at.inode + ino * I.WORDS
    if (w[r + I.MODE] === 0 || w[r + I.NLINK] === 0 || volumeIn(w, this.at, ino) !== FIRST_VOLUME) return
    putInode(this.out, w, this.at, ino, NO_CUT)
    w[r + I.SAVED] = 1
    if (w[r + I.MODE]! >>> 16 !== FileType.LINK) return
    putText(this.out, w, this.at.page + w[r + I.DIRECT]! * PAGE_WORDS, ino, new Float64Array(w.buffer, w.byteOffset + (r + I.SIZE) * 4, 1)[0]!)
  }

  private copyNames(): void {
    const w = this.w
    this.locked(() => {
      const end = Math.min(w[Head.DENTRY_HIGH]!, this.name + NAMES_AT_ONCE)
      for (; this.name < end; this.name++) {
        const r = this.at.dentry + this.name * D.WORDS
        // Free slots, and those that hold more of a long name, have no parent.
        if (w[r + D.PARENT] === 0 || (w[r + D.LENGTH]! & DentryFlag.GONE) !== 0) continue
        if (volumeIn(w, this.at, w[r + D.PARENT]!) !== FIRST_VOLUME) continue
        putEntry(this.out, w, this.at, this.name)
        w[r + D.LENGTH]! |= DentryFlag.SAVED
      }
    })
  }
}
