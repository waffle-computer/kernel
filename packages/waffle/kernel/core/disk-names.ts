/** Names that are saved leave memory and come back, with the core in Rust. Which directory goes, and what the tree has of its names, is said here. */
import { HandleLost } from "../../store/disk/disk-file.ts"
import type { Given, Helpers } from "../../store/disk/helpers.ts"
import { StoreErrno as Errno, FileType, Head, InodeField, SOURCE_WORDS } from "../core.ts"
import { eachPlace, Item } from "../core-ts/files/src/shared/index.ts"
import {
  DIRECT_PAGES,
  fileAt,
  INLINE_NAME_WORDS,
  OVERFLOW_WORDS,
} from "../core-ts/files/src/shared/layout.ts"
import { Saved, SavedName, TYPE_SHIFT } from "../core-ts/files/src/shared/records.ts"
import { GIVEN_NAME } from "./area.ts"
import type { DiskCore } from "./disk.ts"
import { DiskList, Leaving } from "./shared-numbers.ts"

/** Try this often when programs take the room that was just made. */
const ROOM_TRIES = 3
/** With less than one row of so many free, directories leave until one more of so many is. */
const FEW = 8
const NAME_BYTES = (1 << TYPE_SHIFT) - 1
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const NO_TEXT = new Int32Array(0)
const rowsFor = (words: number): number => Math.ceil(words / OVERFLOW_WORDS)

/** What the tree has of a file, but not where all of its pages are. */
interface SavedFile {
  /** As in `Saved`. */
  readonly inode: Int32Array
  /** Where the first pages are, as its row in memory says it. */
  readonly places: Int32Array
  /** What a link says, or where the contents of a file are. */
  readonly text: Int32Array
}
/** A name, and what it leads to. */
export interface SavedEntry extends SavedFile {
  readonly file: number
  readonly cookie: number
  readonly length: number
  readonly name: Int32Array
}
/** How many rows are free. */
export interface FreeRows {
  inodes: number
  entries: number
}

/** `NameCache` with the core in Rust. */
export class NamesInRust implements Readonly<Helpers["names"]> {
  brought = 0
  evicted = 0
  /** Directories with names in memory: their rows by number. Those that came first are first, and leave first. */
  private readonly here = new Map<number, number>()
  /**
   * Rows of files with several names, by number: the names can be in directories that are not in memory. Some have left memory since,
   * see `rowOf`.
   */
  private readonly shared = new Map<number, number>()
  /** Rows of files whose names all are in such directories. */
  private readonly loose = new Map<number, number>()
  constructor(
    private readonly core: DiskCore,
    private readonly given: Pick<Given, "w" | "at" | "index" | "isTreeCurrent">,
  ) {}

  /** A save has taken this file. It says the lists on which the file belongs now, as bits of `DiskList`. */
  list(file: number, row: number, lists: number): void {
    if (lists === DiskList.NONE) {
      this.here.delete(file)
      this.shared.delete(file)
    }
    // It keeps its place there, but can have another row than before.
    if ((lists & DiskList.WHOLE) !== 0) this.here.set(file, row)
    if ((lists & DiskList.SHARED) !== 0) this.shared.set(file, row)
    if ((lists & DiskList.LOOSE) !== 0) this.loose.set(file, row)
  }
  /** The row of a file with several names, if it is in memory. */
  private rowOf(file: number): number | undefined {
    const { w, at } = this.given
    const row = this.shared.get(file)
    if (row === undefined) return undefined
    const inode = at.inode + row * InodeField.WORDS
    // Only this Worker frees the row of a saved file, so it needs no lock for a look.
    const isThere =
      fileAt(w, at, row) === file &&
      w[inode + InodeField.MODE] !== 0 &&
      w[inode + InodeField.VOLUME] === 0
    if (isThere) return row
    this.shared.delete(file)
    return undefined
  }

  /**
   * A name goes away that no program can see, of a file with `saved` names in the tree. When its inode is in memory, that is told too.
   * `undefined` when it is not there, and false when the name has to stay until a save has told the tree of other names.
   */
  loseName(file: number, saved: number): boolean | undefined {
    const row = this.rowOf(file)
    if (row === undefined) return undefined
    return saved > 1 && this.core.loseSavedName(row, file)
  }

  // ---- From disk ----

  /** Bring the names of the directory in `row` into memory, with the files they lead to. 0, or -errno. */
  bring(row: number): number {
    const file = fileAt(this.given.w, this.given.at, row)
    const names = this.read(file)
    if (!names) return -Errno.IO
    const wanted = names.reduce((sum, name) => sum + rowsOf(name), 0)
    for (let tries = 0; tries < ROOM_TRIES; tries++) {
      if (!this.makeRoom({ inodes: names.length, entries: wanted }, row)) return -Errno.NOSPC
      const errno = this.arrive(row, file, names, wanted)
      if (errno !== -Errno.NOSPC) return errno
    }
    return -Errno.NOSPC
  }
  /** `ENOSPC` when programs have taken the room again. */
  private arrive(row: number, file: number, names: readonly SavedEntry[], wanted: number): number {
    const { core, shared } = this
    const errno = core.expectNames(row, file, { inodes: names.length, entries: wanted })
    if (errno <= 0) return errno
    const came = new Map<number, number>()
    for (let from = 0; from < names.length;) {
      const count = this.putSome(row, names, from, came)
      if (count < 0) return count
      from += count
    }
    if (!core.namesThere(row, file)) return 0
    for (const [each, at] of came) shared.set(each, at)
    this.here.set(file, row)
    this.given.w[Head.NAMES_IN] = ++this.brought
    return 0
  }
  /**
   * Puts as many of the names behind `from` into the tables as the stage has room for. Answers how many, or -errno. `came` has the rows
   * of files with several names that have come before with these. One that comes twice needs its row for the second name.
   */
  private putSome(
    directory: number,
    names: readonly SavedEntry[],
    from: number,
    came: Map<number, number>,
  ): number {
    const { stage } = this.core
    const twice = new Map<number, number>()
    let count = 0
    let at = 0
    for (const name of names.slice(from)) {
      const row = came.get(name.file) ?? this.rowOf(name.file) ?? 0
      const words = wordsFor(name, row)
      if (at + words > stage.length || twice.has(name.file)) break
      putGiven(stage, at, name, row)
      if (row === 0 && name.inode[Saved.NLINK]! > 1) twice.set(name.file, count)
      at += words
      count++
    }
    const errno = this.core.putNames(directory, count)
    if (errno < 0) return errno
    for (const [file, place] of twice) came.set(file, stage[place]!)
    return count
  }

  /** All names of a directory with their files. Undefined when the disk does not have what was written there. */
  private read(directory: number): SavedEntry[] | undefined {
    try {
      const names = this.readNames(directory)
      const all: SavedEntry[] = []
      for (const name of names) {
        const file = this.readFile(name.file)
        if (!file) return undefined
        const entry = { ...name, ...file }
        // No program can have made one that is longer than the whole stage.
        if (wordsFor(entry, 0) > this.core.stage.length) return undefined
        all.push(entry)
      }
      return all
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return undefined
    }
  }
  private readNames(directory: number): Omit<SavedEntry, keyof SavedFile>[] {
    const names: Omit<SavedEntry, keyof SavedFile>[] = []
    this.given.index.tree.scanFile(
      directory,
      Item.NAME,
      0,
      (file, kind, cookie, words, at, length) => {
        if (file !== directory || kind !== Item.NAME) return false
        names.push({
          file: words[at + SavedName.CHILD]!,
          cookie,
          length: words[at + SavedName.LENGTH]! & NAME_BYTES,
          name: words.slice(at + SavedName.NAME, at + length),
        })
        return true
      },
    )
    return names
  }
  private readFile(file: number): SavedFile | undefined {
    const inode = new Int32Array(Saved.WORDS)
    const places = new Int32Array(DIRECT_PAGES)
    const texts: Int32Array[] = []
    let isFound = false
    const place = (page: number, block: number): void => {
      if (page < DIRECT_PAGES) places[page] = -block
    }
    this.given.index.tree.scanFile(file, Item.INODE, 0, (of, kind, arg, words, at, length) => {
      if (of !== file || kind > Item.BLOCKS) return false
      if (kind === Item.INODE) {
        isFound = true
        inode.set(words.subarray(at, at + length))
      }
      if (kind === Item.TEXT) texts.push(words.slice(at, at + length))
      if (kind !== Item.BLOCKS) return true
      // The places of others are looked up when they are needed.
      if (arg === 0) eachPlace(words, at, length, place)
      return false
    })
    const text = joined(texts)
    return isFound && text.length === textWords(inode) ? { inode, places, text } : undefined
  }

  // ---- Room ----

  /** After a save: with less than an eighth of the tables free, let directories leave until a quarter is. */
  tidy(): void {
    const { core } = this
    const { inodes, dentries } = this.given.at
    for (const [file, row] of this.loose) {
      if (!this.given.isTreeCurrent()) break
      if (core.letFileGo(row, file) !== Leaving.Stays) this.loose.delete(file)
    }
    this.makeRoom({ inodes: Math.floor(inodes / FEW), entries: Math.floor(dentries / FEW) })
  }
  /** Make sure of free rows. `keep` is a row that must stay, or 0. False when too much is in use, or not saved. */
  private makeRoom(wanted: Readonly<FreeRows>, keep = 0): boolean {
    if (this.hasRoom(wanted)) return true
    const { inodes, dentries } = this.given.at
    // Some more at once, or every directory that comes would have to look for one that can go.
    const most = {
      inodes: wanted.inodes + Math.floor(inodes / FEW),
      entries: wanted.entries + Math.floor(dentries / FEW),
    }
    const free = this.core.countFreeRows(most)
    // A directory can only leave after all those below it.
    while (this.given.isTreeCurrent() && !isEnough(free, most) && this.letSomeGo(free, most, keep));
    return this.hasRoom(wanted)
  }
  private hasRoom(wanted: Readonly<FreeRows>): boolean {
    return isEnough(this.core.countFreeRows(wanted), wanted)
  }
  /** Lets directories leave until `most` rows are free. Answers whether one has left. */
  private letSomeGo(free: FreeRows, most: Readonly<FreeRows>, keep: number): boolean {
    const before = this.evicted
    for (const [file, row] of this.here) {
      if (isEnough(free, most)) break
      const { leaving, made } = this.core.letNamesGo(row, file, keep)
      if (leaving !== Leaving.Stays) this.here.delete(file)
      if (leaving !== Leaving.Gone) continue
      free.inodes += made.inodes
      free.entries += made.entries
      this.given.w[Head.NAMES_OUT] = ++this.evicted
    }
    return this.evicted > before
  }
}

const isEnough = (free: Readonly<FreeRows>, wanted: Readonly<FreeRows>): boolean =>
  free.inodes >= wanted.inodes && free.entries >= wanted.entries
/** How many rows a name takes with its text. */
export const rowsOf = ({ name, text }: SavedEntry): number =>
  1 + (name.length > INLINE_NAME_WORDS ? rowsFor(name.length) : 0) + rowsFor(text.length)
/** How long the text of a file is that has one. */
function textWords(inode: Int32Array): number {
  const type = inode[Saved.MODE]! >>> TYPE_SHIFT
  if (type === FileType.LINK) return Math.ceil((inode[Saved.SIZE]! >>> 0) / WORD_BYTES)
  return type === FileType.FILE && inode[Saved.AUX] !== 0 ? SOURCE_WORDS : 0
}

/** How many words a name takes on the stage, see `GIVEN_NAME`. For a file in memory it needs nothing but the name. */
function wordsFor({ name, inode, places, text }: SavedEntry, row: number): number {
  const ofName = GIVEN_NAME.WORDS + name.length
  return row === 0 ? ofName + inode.length + places.length + text.length : ofName
}
/** Puts it onto the stage for `put_names`. `row` is where its file is in memory, or 0. */
export function putGiven(stage: Int32Array, at: number, entry: SavedEntry, row: number): void {
  const { file, cookie, length, name, inode, places, text } = entry
  stage[at + GIVEN_NAME.ROW] = row
  stage[at + GIVEN_NAME.FILE] = file
  stage[at + GIVEN_NAME.COOKIE] = cookie
  stage[at + GIVEN_NAME.LENGTH] = length
  stage[at + GIVEN_NAME.TEXT] = text.length * WORD_BYTES
  let to = at + GIVEN_NAME.WORDS
  const pieces = row === 0 ? [name, inode, places, text] : [name]
  for (const piece of pieces) {
    stage.set(piece, to)
    to += piece.length
  }
}
function joined(pieces: readonly Int32Array[]): Int32Array {
  if (pieces.length < 2) return pieces[0] ?? NO_TEXT
  const all = new Int32Array(pieces.reduce((sum, piece) => sum + piece.length, 0))
  let at = 0
  for (const piece of pieces) {
    all.set(piece, at)
    at += piece.length
  }
  return all
}
