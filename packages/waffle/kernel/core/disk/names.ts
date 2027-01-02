/** Names that are saved leave memory and come back, with the core in Rust. Which directory goes is said here. */
import type { Given, NameCache, PageCache } from "../../../store/disk/helpers.ts"
import { following, namedBy, namesIn, type SavedEntry } from "../../../store/disk/saved-names.ts"
import { hashOf } from "../../tables/name-hash.ts"
import { Errno } from "../../tables/files.ts"
import {
  Absent,
  LOAD_HASH,
  LOAD_TABLE,
  LOAD_NAMES,
  Head,
  InodeField,
  fileAt,
  INLINE_NAME_WORDS,
  OVERFLOW_WORDS,
} from "../../tables/store.ts"
import { Saved } from "../../../store/log/records.ts"
import { GIVEN_NAME, LISTED_NAME } from "../area.ts"
import type { DiskCore } from "./disk.ts"
import { DiskList, Leaving, ListedAs } from "../shared-numbers.ts"
import { NameRoom } from "./name-room.ts"
import type { NameLimits } from "./limits.ts"

/** Try this often when programs take the room that was just made. */
const ROOM_TRIES = 3
const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const rowsFor = (words: number): number => Math.ceil(words / OVERFLOW_WORDS)

/** How many rows are free. */
export interface FreeRows {
  inodes: number
  entries: number
}

export class NamesInRust implements NameCache {
  brought = 0
  readonly room: NameRoom
  get evicted(): number {
    return this.room.evicted
  }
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
    cache: PageCache,
    private readonly limits: NameLimits,
  ) {
    this.room = new NameRoom(core, given, cache, limits)
  }

  /** A save has taken this file. It says the lists on which the file belongs now, as bits of `DiskList`. */
  list(file: number, row: number, lists: number): void {
    if (lists === DiskList.NONE) {
      this.room.forget(file)
      this.shared.delete(file)
    }
    // It keeps its place there, but can have another row than before.
    if ((lists & DiskList.WHOLE) !== 0) this.room.here.set(file, row)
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

  asked(row: number): void {
    this.room.asked(fileAt(this.given.w, this.given.at, row), row)
  }
  /** Bring a whole directory, its table, or the saved names with the requested hash. */
  bring(row: number, first = LOAD_NAMES, hash = 0, afterSave = false): number {
    const { w, at } = this.given
    const file = fileAt(w, at, row)
    const inode = at.inode + row * InodeField.WORDS
    const absent = w[inode + InodeField.ABSENT]
    this.room.asked(file, row)
    // If the directory has changed hands or another request has already
    // brought the names, the caller looks again without making room.
    if (first === LOAD_HASH) {
      if (absent !== Absent.SOME) return 0
      return this.byHash(row, file, hash, afterSave)
    }
    if (absent !== Absent.ALL) return 0
    if (!this.core.expectNames(row, file, { inodes: 0, entries: 0 })) return 0
    const late = first === LOAD_TABLE
    if (late || w[inode + InodeField.COUNT]! >= at.inodes)
      return this.room.table(row, file, row, late)
    const errno = this.whole(row, file)
    if (errno !== -Errno.NOSPC || !afterSave) return errno
    return this.room.table(row, file, row)
  }
  private whole(row: number, file: number): number {
    const names = this.read(file)
    if (!names) return -Errno.IO
    const wanted = names.reduce((sum, name) => sum + rowsOf(name), 0)
    for (let tries = 0; tries < ROOM_TRIES; tries++) {
      if (!this.room.makeRoom({ inodes: names.length, entries: wanted }, row)) return -Errno.NOSPC
      const errno = this.arrive(row, file, names, wanted)
      if (errno !== -Errno.NOSPC) return errno
    }
    return -Errno.NOSPC
  }
  /** The cookie distinguishes a name still on disk from another with the same hash
   * that was removed since the last save. Only this Worker moves names in the table. */
  private byHash(row: number, file: number, hash: number, afterSave: boolean): number {
    const cookies = this.core.findAway(row, file, hash)
    for (const cookie of cookies) {
      const entry = namedBy(this.given.index, file, cookie, hash)
      if (entry === undefined) return -Errno.IO
      if (entry === null) return this.core.putOneName(row, file, this.room.next(file), true)
      if (wordsFor(entry, 0) > this.core.stage.length) return -Errno.IO
      const child = this.one(row, file, entry, afterSave)
      if (child < 0) return child
      if (child > 0 && this.room.follows(file, cookie)) this.neighbours(row, file, cookie, child)
    }
    return 0
  }
  private neighbours(row: number, file: number, cookie: number, keep: number): void {
    if (!this.limits.neighbours) return
    const { core } = this
    const entries = following(this.given.index, file, cookie, this.limits.neighbours)
    if (!entries) return this.room.stopReadingAhead(file)
    if (entries.length === 0) return
    // Don't give up another name for one that came or changed since the last save.
    const names = entries.map(({ name, length, cookie }) => ({
      hash: hashOf(name, length),
      cookie,
    }))
    if (!core.whichAreListed(row, file, names)) return
    const away = entries.filter(
      (entry, i) =>
        core.stage[i * LISTED_NAME.WORDS + LISTED_NAME.FILE] === ListedAs.SAVED &&
        wordsFor(entry, 0) <= core.stage.length,
    )
    if (away.length === 0) return
    const spare = this.room.forNeighbours(row, file, keep, {
      inodes: away.length,
      entries: away.reduce((sum, entry) => sum + rowsOf(entry), 0),
    })
    for (const entry of away) {
      const rows = rowsOf(entry)
      if (spare.inodes === 0 || spare.entries < rows) break
      if (this.one(row, file, entry) <= 0) break
      this.room.follows(file, entry.cookie)
      spare.inodes--
      spare.entries -= rows
    }
  }
  /** The file's row, zero when no longer wanted, or a negative errno.
   * Only a requested name has a save attempt and can make room. */
  private one(row: number, file: number, entry: SavedEntry, afterSave?: boolean): number {
    for (let tries = 0; tries <= ROOM_TRIES; tries++) {
      // A second link only needs a name. Making room for it may evict the file,
      // so find its row again on each try.
      const shared = this.rowOf(entry.file)
      putGiven(this.core.stage, 0, entry, shared ?? 0)
      const child = this.core.putOneName(row, file, this.room.next(file))
      if (child === -Errno.NOSPC && afterSave !== undefined && tries < ROOM_TRIES) {
        const wanted = shared
          ? { inodes: 0, entries: rowsOf(entry) - rowsFor(entry.text.length) }
          : { inodes: 1, entries: rowsOf(entry) }
        if (!this.room.makeRoom(wanted, 0, afterSave)) return -Errno.NOSPC
        continue
      }
      if (child <= 0) return child
      if (entry.inode[Saved.NLINK]! > 1) this.shared.set(entry.file, child)
      this.given.w[Head.NAMES_IN] = ++this.brought
      return child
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
    this.room.here.set(file, row)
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
    for (let i = from; i < names.length; i++) {
      const name = names[i]!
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
    const names = namesIn(this.given.index, directory)
    // No program can have made one that is longer than the whole stage.
    const isPossible = names?.every((name) => wordsFor(name, 0) <= this.core.stage.length)
    return isPossible ? names : undefined
  }

  /** Give loose files back before looking at directories. */
  tidy(): void {
    for (const [file, row] of this.loose) {
      if (!this.given.isTreeCurrent()) break
      if (this.core.letFileGo(row, file) !== Leaving.Stays) this.loose.delete(file)
    }
    this.room.tidy()
  }
}

/** How many rows a name takes with its text. */
export const rowsOf = ({ name, text }: SavedEntry): number =>
  1 + (name.length > INLINE_NAME_WORDS ? rowsFor(name.length) : 0) + rowsFor(text.length)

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
  stage.set(name, to)
  if (row !== 0) return
  to += name.length
  stage.set(inode, to)
  to += inode.length
  stage.set(places, to)
  if (text.length !== 0) stage.set(text, to + places.length)
}
