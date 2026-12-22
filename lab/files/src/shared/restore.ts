import { FileType, ROOT_INO } from "../store.ts"
import { eachPlace, firstPageOf, type Index, Item } from "./index.ts"
import { DentryField as D, DIRECT_PAGES, Head, InodeField as I, type Layout, NO_CUT, OVERFLOW_WORDS, OverflowField as O } from "./layout.ts"
import { markCold } from "./page-cache.ts"
import { Saved, SavedName, timeAt, TYPE_SHIFT } from "./records.ts"
import { SharedStore, TOO_MANY_NAMES } from "./shared-store.ts"

const NAME_BYTES = (1 << TYPE_SHIFT) - 1

/** Fill the tables from the tree, which has every file's items in a row: first the inode, then what depends on it. */
export function restore(index: Index, memory: SharedArrayBuffer, at: Layout, owner: number): void {
  new Restore(memory, at, owner).run(index)
}

class Restore {
  private readonly w: Int32Array
  private readonly f: Float64Array
  private readonly store: SharedStore
  /** Giving a directory its names moves its cookie. */
  private readonly cookies: [r: number, cookie: number][] = []
  private high = ROOT_INO + 1
  constructor(
    memory: SharedArrayBuffer,
    private readonly at: Layout,
    owner: number,
  ) {
    this.w = new Int32Array(memory, at.base * 4)
    this.f = new Float64Array(memory, at.base * 4)
    this.store = new SharedStore(memory, at, owner)
  }

  run(index: Index): void {
    const { w } = this
    index.tree.scan(ROOT_INO, Item.INODE, 0, (file, kind, arg, words, at, length) => {
      const r = this.at.inode + file * I.WORDS
      if (kind === Item.INODE) this.inode(file, r, words.slice(at, at + length))
      // A file without a name was open when its last owner stopped. Nobody can reach it, and the first commit drops it.
      else if (w[r + I.MODE] !== 0) this.part(file, r, kind, arg, words, at, length)
      return true
    })
    for (const [r, cookie] of this.cookies) w[r + I.COOKIE] = cookie
    w[Head.INODE_HIGH] = this.high
    for (let ino = this.high - 1; ino >= ROOT_INO; ino--) {
      const r = this.at.inode + ino * I.WORDS
      if (w[r + I.MODE] !== 0) continue
      w[r + I.DIRTY] = w[Head.INODE_FREE]!
      w[Head.INODE_FREE] = ino
    }
  }

  private inode(file: number, r: number, short: Int32Array): void {
    if (file >= this.at.inodes) throw new Error("the volume has more files than the table")
    this.high = file + 1
    const saved = new Int32Array(Saved.WORDS)
    saved.set(short)
    if (saved[Saved.NLINK] === 0) return
    const { w, f } = this
    w[r + I.MODE] = saved[Saved.MODE]!
    w[r + I.NLINK] = saved[Saved.NLINK]!
    w[r + I.UID] = saved[Saved.UID]!
    w[r + I.GID] = saved[Saved.GID]!
    if (saved[Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR) w[r + I.PARENT] = saved[Saved.PARENT]!
    else w[r + I.AUX] = saved[Saved.DEVICE]!
    w[r + I.CUT] = NO_CUT
    w[r + I.SAVED] = 1
    f[(r + I.SIZE) >> 1] = saved[Saved.SIZE_HIGH]! * 2 ** 32 + (saved[Saved.SIZE]! >>> 0)
    f[(r + I.MTIME) >> 1] = timeAt(saved, Saved.MTIME)
    f[(r + I.CTIME) >> 1] = timeAt(saved, Saved.CTIME)
    f[(r + I.ATIME) >> 1] = timeAt(saved, Saved.ATIME)
    this.cookies.push([r, saved[Saved.COOKIE]!])
  }

  private part(file: number, r: number, kind: number, arg: number, words: Int32Array, at: number, length: number): void {
    // Contents stay on disk until somebody reads them, and so do the maps of large files.
    if (kind === Item.BLOCKS) eachPlace(words, at, length, (i, block) => this.place(r, firstPageOf(arg) + i, block))
    if (kind === Item.TEXT) this.text(r, arg, words.subarray(at, at + length))
    if (kind !== Item.NAME) return
    const from = words.byteOffset + (at + SavedName.NAME) * 4
    this.store.restoreEntry(file, words[at + SavedName.CHILD]!, new Uint8Array(words.buffer, from, words[at + SavedName.LENGTH]! & NAME_BYTES), arg)
  }

  private place(r: number, index: number, block: number): void {
    if (index < DIRECT_PAGES) this.w[r + I.DIRECT + index] = -block
    else markCold(this.w, r, index)
  }

  /** Where the next slot's number goes, and how many words of the text are there. */
  private link = 0
  private done = 0
  /** Pieces of a link's text come one after another. */
  private text(r: number, piece: number, words: Int32Array): void {
    if (piece === 0) {
      this.link = r + I.DIRECT
      this.done = 0
    }
    for (const word of words) {
      const within = this.done++ % OVERFLOW_WORDS
      if (within === 0) this.addSlot()
      this.w[this.link - O.NEXT + O.NAME + within] = word
    }
  }
  /** `link` is a word of the last slot afterwards. */
  private addSlot(): void {
    const { w, at } = this
    const slot = w[Head.DENTRY_HIGH]!
    if (slot >= at.dentries) throw new Error(TOO_MANY_NAMES)
    w[Head.DENTRY_HIGH] = slot + 1
    w[this.link] = slot
    this.link = at.dentry + slot * D.WORDS + O.NEXT
  }
}
