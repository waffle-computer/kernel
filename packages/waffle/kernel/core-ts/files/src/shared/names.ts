import { Errno, FileType, ROOT_INO, SOURCE_WORDS } from "../store.ts"
import { freePage, freeSlot, type Locked } from "./changes.ts"
import { HandleLost } from "./disk-file.ts"
import { eachPlace, type Index, Item } from "./index.ts"
import {
  DentryField as D, DentryFlag, DIRECT_PAGES, fileAt, isStaying, Head, INLINE_NAME_WORDS, InodeField as I, type Layout, ModeFlag, NAME_LENGTH, OVERFLOW_WORDS, OverflowField as O,
  PAGE, PAGE_WORDS, PageField as P,
} from "./layout.ts"
import { bucketOf, hashOf } from "./name-hash.ts"
import { markCold } from "./page-cache.ts"
import { SavedName, takeInode, TYPE_SHIFT } from "./records.ts"

/** Try this often when programs take the room that was just made. */
const ROOM_TRIES = 3
/** A directory with programs stays only up to this share of the rows. The others need room, too. */
const PROGRAMS_SHARE = 1 / 4
const NAME_BYTES = (1 << TYPE_SHIFT) - 1
const slotsFor = (words: number): number => Math.ceil(words / OVERFLOW_WORDS)

/** A name as the tree has it. */
interface Entry {
  readonly file: number
  readonly cookie: number
  readonly length: number
  readonly name: Int32Array
  /** What a symbolic link says, or what the contents of a file are that are not in the volume. */
  text: Int32Array | undefined
}
/** Everything that a directory leads to, made ready before the lock is taken. */
interface Found {
  readonly entries: readonly Entry[]
  /** A row for each entry, as it will stand in the table. */
  readonly rows: Int32Array
  readonly slots: number
}

/**
 * Names and inodes that are saved can leave memory too, a directory at a time: all names of a directory are in memory,
 * each with its inode, or none is. So a name that is not found does not exist as soon as its directory is there, and
 * whoever has a row in use also has everything above it.
 */
export class NameCache {
  /** Directories that came from disk, and that left memory. */
  brought = 0
  evicted = 0
  /** Directories with names in memory: their rows by number. Those that came first are first, and leave first. */
  private readonly here = new Map<number, number>()
  /** Rows of files with several names, by number: the names can be in directories that are not in memory. */
  private readonly shared = new Map<number, number>()
  /** Rows of files whose names all are in such directories. */
  private readonly loose = new Set<number>()
  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    private readonly locked: Locked,
    private readonly index: Index,
    /** The tree has everything that was taken from memory. What it does not have must stay. */
    private readonly isTreeCurrent: () => boolean,
  ) {}

  private inode(row: number): number {
    return this.at.inode + row * I.WORDS
  }
  private typeAt(r: number): number {
    return this.w[r + I.MODE]! >>> TYPE_SHIFT
  }

  // ---- What commits tell ----

  /** A commit takes this inode. With the lock held. */
  saved(row: number): void {
    const { w } = this
    const r = this.inode(row)
    const file = fileAt(w, this.at, row)
    if (w[r + I.NLINK] === 0) return
    if (this.typeAt(r) === FileType.DIR) {
      if (w[r + I.COUNT]! > 0 && w[r + I.ABSENT] === 0 && !this.here.has(file)) this.here.set(file, row)
      return
    }
    if (w[r + I.NLINK]! > 1) this.shared.set(file, row)
    if (w[r + I.NAMED] === 0) this.loose.add(row)
  }
  /** A commit takes note that this file is gone. */
  dropped(file: number): void {
    this.here.delete(file)
    this.shared.delete(file)
  }

  /**
   * A name goes away that no program can see, of a file with `saved` names in the tree. When its inode is in memory, that is told too.
   * `undefined` when it is not there, and false when the name has to stay until a commit has told the tree of other names.
   */
  loseName(file: number, saved: number): boolean | undefined {
    const row = this.shared.get(file)
    if (row === undefined) return undefined
    return this.locked(() => {
      const { w } = this
      const r = this.inode(row)
      if (saved < 2 || w[r + I.NLINK]! < 2) return false
      w[r + I.NLINK]!--
      // What `stat` has found is kept for as long as this stays.
      w[r + I.SEQ]! += 2
      return true
    })
  }

  // ---- From disk ----

  /** Before anybody else sees the memory: put the top directory there, without its names. */
  static mount(index: Index, memory: SharedArrayBuffer, at: Layout): void {
    const w = new Int32Array(memory, at.base * 4)
    const f = new Float64Array(memory, at.base * 4)
    const { tree } = index
    // Also when nothing is left of the volume: the files that are gone had numbers too.
    w[Head.NEXT_FILE] = index.nextFile
    if (!tree.find(ROOT_INO, Item.INODE, 0)) return
    const r = at.inode + ROOT_INO * I.WORDS
    takeInode(tree.words, tree.at, tree.length, w, f, r, ROOT_INO)
    w[r + I.PARENT] = ROOT_INO
    w.set(index.latest, Head.LATEST)
  }

  /** Bring the names of the directory in `row` into memory, with the inodes they lead to. 0, or -errno. */
  bring(row: number): number {
    const file = fileAt(this.w, this.at, row)
    const found = this.read(file)
    if (!found) return -Errno.IO
    for (let tries = 0; tries < ROOM_TRIES; tries++) {
      if (!this.makeRoom(found.entries.length, found.slots, row)) return -Errno.NOSPC
      if (this.locked(() => this.arrive(row, file, found))) return 0
    }
    return -Errno.NOSPC
  }

  /** Undefined when the disk does not have what was written there. */
  private read(file: number): Found | undefined {
    try {
      const entries = this.readNames(file)
      const rows = new Int32Array(entries.length * I.WORDS)
      const doubles = new Float64Array(rows.buffer)
      let slots = 0
      for (const [i, entry] of entries.entries()) {
        if (!this.readInode(entry, rows, doubles, i * I.WORDS)) return undefined
        slots += 1 + (entry.name.length > INLINE_NAME_WORDS ? slotsFor(entry.name.length) : 0) + slotsFor(entry.text?.length ?? 0)
      }
      return { entries, rows, slots }
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return undefined
    }
  }
  private readNames(directory: number): Entry[] {
    const entries: Entry[] = []
    this.index.tree.scan(directory, Item.NAME, 0, (file, kind, cookie, words, at, length) => {
      if (file !== directory || kind !== Item.NAME) return false
      entries.push({ file: words[at + SavedName.CHILD]!, cookie, length: words[at + SavedName.LENGTH]! & NAME_BYTES, name: words.slice(at + SavedName.NAME, at + length), text: undefined })
      return true
    })
    return entries
  }
  /** An inode, with its text and where the first pages are. The places of others are looked up when they are needed. */
  private readInode(entry: Entry, m: Int32Array, f: Float64Array, r: number): boolean {
    const texts: Int32Array[] = []
    let isFound = false
    this.index.tree.scan(entry.file, Item.INODE, 0, (file, kind, arg, words, at, length) => {
      if (file !== entry.file || kind > Item.BLOCKS) return false
      if (kind === Item.INODE) {
        isFound = true
        takeInode(words, at, length, m, f, r, file)
      }
      if (kind === Item.TEXT) texts.push(words.slice(at, at + length))
      if (kind !== Item.BLOCKS) return true
      if (arg === 0) eachPlace(words, at, length, (i, block) => void (i < DIRECT_PAGES && (m[r + I.DIRECT + i] = -block)))
      return false
    })
    if (texts.length > 0) entry.text = joined(texts)
    if (!isFound || m[r + I.MODE]! >>> TYPE_SHIFT !== FileType.FILE) return isFound
    markCold(m, r, Math.ceil(f[(r + I.SIZE) >> 1]! / PAGE) - 1)
    return (entry.text?.length ?? 0) === (m[r + I.AUX] === 0 ? 0 : SOURCE_WORDS)
  }

  /**
   * Put them into the tables. False when there is no room any more. A name can be found as soon as it is in its bucket,
   * and all it leads to is there by then. Should this Worker end in the middle, the directory still counts as absent.
   */
  private arrive(row: number, file: number, { entries, rows, slots }: Found): boolean {
    const { w } = this
    const p = this.inode(row)
    // It is gone, or somebody else needed it too.
    if (fileAt(w, this.at, row) !== file || this.typeAt(p) !== FileType.DIR || w[p + I.ABSENT] === 0) return true
    if (!this.hasRoom(entries.length, slots)) return false
    let last = 0
    for (const [i, entry] of entries.entries()) {
      const d = this.putEntry(row, entry, this.childRow(row, entry, rows.subarray(i * I.WORDS, (i + 1) * I.WORDS)), last)
      w[last === 0 ? p + I.FIRST : this.at.dentry + last * D.WORDS + D.NEXT] = d
      last = d
    }
    w[p + I.LAST] = last
    // Whoever looks for a name without the lock looks again if the word that comes last was already there.
    Atomics.add(w, Head.NAMES, 2)
    Atomics.add(w, p + I.SEQ, 2)
    Atomics.store(w, p + I.ABSENT, 0)
    this.here.set(file, row)
    w[Head.NAMES_IN] = ++this.brought
    return true
  }

  /** The row that a name leads to. Another name may have brought it already, and then it can be newer than the tree. */
  private childRow(parent: number, entry: Entry, image: Int32Array): number {
    const { w } = this
    const known = this.shared.get(entry.file)
    if (known !== undefined) {
      w[this.inode(known) + I.NAMED]!++
      return known
    }
    const row = this.takeRow()
    const r = this.inode(row)
    image[I.SEQ] = w[r + I.SEQ]! + 2
    w.set(image, r)
    if (this.typeAt(r) === FileType.DIR) {
      w[r + I.PARENT] = parent
      return row
    }
    w[r + I.NAMED] = 1
    if (entry.text) this.putSlots(r + (this.typeAt(r) === FileType.FILE ? I.AUX : I.DIRECT), entry.text)
    if (w[r + I.NLINK]! > 1) this.shared.set(entry.file, row)
    return row
  }

  private putEntry(parent: number, { cookie, length, name }: Entry, child: number, previous: number): number {
    const { w, at } = this
    const d = this.takeSlot()
    const e = at.dentry + d * D.WORDS
    const hash = hashOf(name, length)
    w[e + D.CHILD] = child
    w[e + D.HASH] = hash
    w[e + D.LENGTH] = length | DentryFlag.SAVED
    w[e + D.NEXT] = 0
    w[e + D.PREVIOUS] = previous
    w[e + D.COOKIE] = cookie
    w[e + D.DIRTY] = 0
    if (name.length <= INLINE_NAME_WORDS) w.set(name, e + D.NAME)
    else this.putSlots(e + D.NAME, name)
    w[e + D.PARENT] = parent
    const bucket = bucketOf(at, hash, parent)
    w[e + D.BUCKET_NEXT] = w[bucket]!
    Atomics.store(w, bucket, d)
    return d
  }
  private putSlots(link: number, words: Int32Array): void {
    const { w, at } = this
    for (let i = 0; i < words.length; i += OVERFLOW_WORDS) {
      const slot = this.takeSlot()
      w[link] = slot
      link = at.dentry + slot * D.WORDS + O.NEXT
      w[link] = 0
      w.set(words.subarray(i, i + OVERFLOW_WORDS), at.dentry + slot * D.WORDS + O.NAME)
    }
  }

  // ---- Room ----

  private takeRow(): number {
    const { w } = this
    const row = w[Head.INODE_FREE]!
    if (row === 0) return w[Head.INODE_HIGH]!++
    w[Head.INODE_FREE] = w[this.inode(row) + I.DIRTY]!
    return row
  }
  private takeSlot(): number {
    const { w } = this
    const slot = w[Head.DENTRY_FREE]!
    if (slot === 0) return w[Head.DENTRY_HIGH]!++
    w[Head.DENTRY_FREE] = w[this.at.dentry + slot * D.WORDS + D.NEXT]!
    return slot
  }

  private hasRoom(rows: number, slots: number): boolean {
    const free = this.free(rows, slots)
    return free.rows >= rows && free.slots >= slots
  }
  /** How many are free. It stops counting at what is wanted. */
  private free(rows: number, slots: number): { rows: number; slots: number } {
    const { w, at } = this
    let freeRows = at.inodes - w[Head.INODE_HIGH]!
    for (let row = w[Head.INODE_FREE]!; row !== 0 && freeRows < rows; row = w[this.inode(row) + I.DIRTY]!) freeRows++
    let freeSlots = at.dentries - w[Head.DENTRY_HIGH]!
    for (let slot = w[Head.DENTRY_FREE]!; slot !== 0 && freeSlots < slots; slot = w[at.dentry + slot * D.WORDS + D.NEXT]!) freeSlots++
    return { rows: freeRows, slots: freeSlots }
  }

  /** After a commit: with less than an eighth of the tables free, let directories leave until a quarter is. */
  tidy(): void {
    for (const row of this.loose) if (this.locked(() => this.letLoose(row))) this.loose.delete(row)
    this.makeRoom(this.at.inodes >> 3, this.at.dentries >> 3, 0)
  }

  /** Make sure of free rows and slots. `keep` is a row that must stay. False when too much is in use, or not saved. */
  private makeRoom(rows: number, slots: number, keep: number): boolean {
    if (this.locked(() => this.hasRoom(rows, slots))) return true
    // Some more at once, or every directory that comes would have to look for one that can go.
    const free = this.locked(() => this.free(rows + (this.at.inodes >> 3), slots + (this.at.dentries >> 3)))
    const wanted = { rows: rows + (this.at.inodes >> 3), slots: slots + (this.at.dentries >> 3) }
    let isMoving = this.isTreeCurrent()
    // A directory can only leave after all those below it.
    while (isMoving) {
      const before = this.evicted
      for (const [file, row] of this.here) {
        if (free.rows >= wanted.rows && free.slots >= wanted.slots) break
        this.locked(() => this.evict(file, row, keep, free))
      }
      isMoving = this.evicted > before && (free.rows < wanted.rows || free.slots < wanted.slots)
    }
    return this.locked(() => this.hasRoom(rows, slots))
  }

  /** Let all names of a directory leave, if they are saved and nobody uses what they lead to. */
  private evict(file: number, row: number, keep: number, free: { rows: number; slots: number }): void {
    const { w, at } = this
    const p = this.inode(row)
    if (w[p + I.COUNT] === 0) {
      this.here.delete(file)
      return
    }
    // A name that was taken away and is still in the tree makes its directory unsaved, too.
    if (w[p + I.DIRTY] !== 0) return
    for (let d = w[p + I.FIRST]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.NEXT]!) if (!this.mayGo(d, keep)) return
    Atomics.add(w, Head.NAMES, 1)
    Atomics.add(w, Head.MOVED, 1)
    Atomics.add(w, p + I.SEQ, 1)
    w[p + I.ABSENT] = 1
    let d = w[p + I.FIRST]!
    w[p + I.FIRST] = 0
    w[p + I.LAST] = 0
    while (d !== 0) {
      const next = w[at.dentry + d * D.WORDS + D.NEXT]!
      this.removeEntry(d, row, free)
      d = next
    }
    Atomics.add(w, p + I.SEQ, 1)
    Atomics.add(w, Head.MOVED, 1)
    Atomics.add(w, Head.NAMES, 1)
    this.here.delete(file)
    w[Head.NAMES_OUT] = ++this.evicted
  }

  private mayGo(d: number, keep: number): boolean {
    const { w } = this
    const e = this.at.dentry + d * D.WORDS
    const child = w[e + D.CHILD]!
    const r = this.inode(child)
    if (w[e + D.DIRTY] !== 0 || child === keep || this.isForStarts(e)) return false
    if (this.typeAt(r) === FileType.DIR) return this.isIdle(child) && (w[r + I.COUNT] === 0 || w[r + I.ABSENT] !== 0)
    // With a name in another directory the row stays, and must be found again when this name comes back. All its names can
    // be in this one, too, so nobody may have it in use either way.
    if (w[r + I.NAMED]! > 1 && !this.shared.has(fileAt(w, this.at, child))) return false
    return this.isIdle(child) && this.isSaved(r)
  }
  /**
   * Programs of the system image have their contents in memory, so they can start also when the disk is gone for good. They
   * need their names for that, and nobody could bring those back.
   */
  private isForStarts(e: number): boolean {
    const { w } = this
    const isProgram = (w[this.inode(w[e + D.CHILD]!) + I.MODE]! & ModeFlag.OF_IMAGE) !== 0
    return isProgram && w[this.inode(w[e + D.PARENT]!) + I.COUNT]! <= this.at.inodes * PROGRAMS_SHARE
  }
  private isIdle(row: number): boolean {
    const { w } = this
    const r = this.inode(row)
    return w[r + I.DIRTY] === 0 && w[r + I.OPENS] === 0 && !isStaying(w, this.at, row)
  }
  /** All its pages are on disk. Maps have no place there, but can be made again. */
  private isSaved(r: number): boolean {
    const { w } = this
    if (this.typeAt(r) !== FileType.FILE) return true
    return this.everyPage(r, (_, q) => w[q + P.STATE] === 0 && (w[q + P.PLACE] !== 0 || w[q + P.INDEX]! < 0))
  }

  private removeEntry(d: number, parent: number, free: { rows: number; slots: number }): void {
    const { w, at } = this
    const e = at.dentry + d * D.WORDS
    let link = bucketOf(at, w[e + D.HASH]!, parent)
    while (w[link] !== d) link = at.dentry + w[link]! * D.WORDS + D.BUCKET_NEXT
    Atomics.store(w, link, w[e + D.BUCKET_NEXT]!)
    const child = w[e + D.CHILD]!
    const r = this.inode(child)
    if (this.typeAt(r) === FileType.DIR || --w[r + I.NAMED]! === 0) this.freeRow(child, free)
    if ((w[e + D.LENGTH]! & NAME_LENGTH) > INLINE_NAME_WORDS * 4) this.freeSlots(w[e + D.NAME]!, free)
    freeSlot(w, at, d)
    free.slots++
  }
  private freeSlots(first: number, free: { slots: number }): void {
    const { w, at } = this
    for (let slot = first; slot !== 0; free.slots++) {
      const next = w[at.dentry + slot * D.WORDS + O.NEXT]!
      freeSlot(w, at, slot)
      slot = next
    }
  }
  /** Its number is not free: the file is still there. */
  private freeRow(row: number, free: { rows: number; slots: number }): void {
    const { w, at } = this
    const r = this.inode(row)
    const type = this.typeAt(r)
    this.shared.delete(fileAt(w, at, row))
    if (type === FileType.FILE) this.everyPage(r, (page, q) => (freePage(w, q, page), true))
    if (type === FileType.FILE) this.freeSlots(w[r + I.AUX]!, free)
    if (type === FileType.LINK) this.freeSlots(w[r + I.DIRECT]!, free)
    const seq = w[r + I.SEQ]!
    w.fill(0, r, r + I.WORDS)
    w[r + I.SEQ] = seq + 2
    w[r + I.DIRTY] = w[Head.INODE_FREE]!
    w[Head.INODE_FREE] = row
    free.rows++
  }

  /** Every page of a file that is in memory, maps after what they name. False as soon as `use` returns that. */
  private everyPage(r: number, use: (page: number, q: number) => boolean): boolean {
    const { w } = this
    for (let i = 0; i < DIRECT_PAGES; i++) if (!this.everyBelow(w[r + I.DIRECT + i]!, 0, use)) return false
    return this.everyBelow(w[r + I.INDIRECT]!, 1, use) && this.everyBelow(w[r + I.DOUBLE]!, 2, use)
  }
  private everyBelow(page: number, depth: number, use: (page: number, q: number) => boolean): boolean {
    if (page <= 0) return true
    const first = this.at.page + page * PAGE_WORDS
    for (let i = 0; depth > 0 && i < PAGE_WORDS; i++) if (!this.everyBelow(this.w[first + i]!, depth - 1, use)) return false
    return use(page, this.at.pageTable + page * P.WORDS)
  }

  /** Free the row of a file that no name in memory leads to. False to ask again after the next commit. */
  private letLoose(row: number): boolean {
    const { w } = this
    const r = this.inode(row)
    const isLoose = this.typeAt(r) !== FileType.DIR && w[r + I.MODE] !== 0 && w[r + I.NLINK] !== 0 && w[r + I.NAMED] === 0
    // Whoever has it open makes it unsaved when they close it, and the commit after that brings it back here.
    if (!isLoose || w[r + I.OPENS] !== 0) return true
    if (w[r + I.DIRTY] !== 0 || isStaying(w, this.at, row) || !this.isTreeCurrent() || !this.isSaved(r)) return false
    this.freeRow(row, { rows: 0, slots: 0 })
    return true
  }
}

function joined(pieces: readonly Int32Array[]): Int32Array {
  const all = new Int32Array(pieces.reduce((sum, piece) => sum + piece.length, 0))
  let at = 0
  for (const piece of pieces) {
    all.set(piece, at)
    at += piece.length
  }
  return all
}
