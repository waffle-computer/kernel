/**
 * What the disk Worker does in the tables, with the core. TypeScript says when and what, reads and writes the file, and has
 * the tree and the log. Each call of the module here is one stretch for which it needs the lock.
 */
import type { Changes, MakeHelpers } from "../../../store/disk/helpers.ts"
import type { Copy } from "../../tables/disk.ts"
import {
  AREA,
  FREE_ROWS,
  LISTED_NAME,
  NAMES_LOOKED,
  PAGES_EXPECTED,
  PAGES_GONE,
  TAKEN_PART,
} from "../area.ts"
import { type CoreModules, type Imports, RustCore } from "../core.ts"
import type { TableOwner } from "../host/table-owner.ts"
import { ListingsInRust } from "./listings.ts"
import { limitsFor, type NameLimits } from "./limits.ts"
import { type FreeRows, NamesInRust } from "./names.ts"
import { MemoryInRust } from "./memory.ts"
import { PagesInRust } from "./pages.ts"
import { Answer } from "../shared-numbers.ts"
import { areaOf } from "../tables.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const STAGE_WORDS = AREA.DISK_STAGE_BYTES / WORD_BYTES
/** Words of a row for the lists of names: which lists, the file and its row. */
const LISTED = 3
/** Of a page that has to be written: the page, its file and its place there. */
const FROZEN = 3
/** Of one that is done: the page and its block. */
const SETTLED = 2
/** Of a page of a file in memory that comes back: the page, which one of its file it is, and its place. */
const EXPECTED = 3
/** So many pages are done in one stretch. Then programs have a turn. */
const SETTLED_AT_ONCE = 1024

/** What the module offers to the disk Worker. It answers one number. The rest is on this Worker's stage. */
interface DiskCalls {
  disk_answered(caller: number): number
  listen_for_change(caller: number, isLate: number, looksAgain: number): number
  take_changed(caller: number, part: number): number
  frozen_pages(caller: number, first: number): number
  settle_pages(caller: number, count: number): number
  let_pages_go(caller: number, hand: number, most: number, enough: number): number
  expect_pages(caller: number, inode: number, first: number, most: number): number
  pages_arrived(
    caller: number,
    inode: number,
    file: number,
    first: number,
    block: number,
    count: number,
  ): number
  settle_aside(caller: number, count: number): number
  expect_aside(caller: number, inode: number, first: number, most: number): number
  aside_arrived(caller: number, inode: number): number
  which_are_lost(caller: number, count: number, isFirst: number): number
  put_map(caller: number, inode: number, file: number, map: number): number
  expect_names(caller: number, inode: number, file: number, rows: number, entries: number): number
  put_names(caller: number, directory: number, count: number): number
  put_one_name(
    caller: number,
    inode: number,
    file: number,
    before: number,
    cookie: number,
    missing: number,
  ): number
  let_some_go(
    caller: number,
    inode: number,
    file: number,
    keep: number,
    from: number,
    cookie: number,
    left: number,
    most: number,
    files: number,
    entries: number,
  ): number
  names_there(caller: number, inode: number, file: number): number
  let_names_go(caller: number, inode: number, file: number, keep: number): number
  let_file_go(caller: number, inode: number, file: number): number
  count_free_rows(caller: number, rows: number, entries: number): number
  lose_saved_name(caller: number, inode: number, file: number): number
  name_table_pages(cache: number): number
  expect_away(caller: number, pages: number): number
  away_there(caller: number, inode: number, file: number, names: number): number
  give_away_up(caller: number): number
  let_away_go(
    caller: number,
    inode: number,
    file: number,
    releaseNames: number,
    keep: number,
  ): number
  find_away(caller: number, inode: number, file: number, hash: number): number
  which_are_listed(caller: number, inode: number, file: number, count: number): number
  names_behind(
    caller: number,
    inode: number,
    file: number,
    cookie: number,
    from: number,
    seen: number,
    room: number,
    most: number,
  ): number
  put_answer(caller: number, load: number, bytes: number): number
  take_answers_back(caller: number): number
}
/** Whoever has to know on which lists the disk Worker has a file. */
export type Listed = Pick<NamesInRust, "list">
/** Pages that have left memory. */
export interface PagesGone {
  /** The page at which the call has looked last, and at how many. */
  readonly hand: number
  readonly seen: number
  /** So many of saved files have left. */
  readonly gone: number
  /** These are of files in memory, so somebody has to keep their bytes first. They are frozen until `settleAside`. */
  readonly aside: Int32Array
  /** So many could leave, but stay for somebody who has asked for them. */
  readonly kept: number
}
/** A page in the cache for one whose bytes are at this place. */
interface PlaceExpected {
  readonly page: number
  readonly place: number
}
/** A place, and the page for which it was given. */
export interface Kept {
  readonly row: number
  readonly index: number
  readonly place: number
}
/** Pages of a file that lie one behind the other on the disk, and those in memory that are for them. */
export interface PagesExpected {
  readonly inode: number
  readonly file: number
  readonly first: number
  readonly block: number
  readonly pages: Int32Array
  /** The page of the file's map that has to be there before, as `MapPage`, or 0. */
  readonly map: number
}
/** The name of a directory at which a look at those in memory was last. */
export interface NameSeen {
  readonly entry: number
  readonly cookie: number
}
/** Who has asked for what in a directory. */
export interface Listing {
  /** The row of `LOADS` with the question. */
  readonly load: number
  /** The row of the directory, and its number on the disk. */
  readonly row: number
  readonly file: number
  /** What is behind this one. */
  readonly cookie: number
}
/** A name that the tree has. */
interface NameListed {
  readonly hash: number
  readonly cookie: number
}
/** Names of a directory that are in memory. */
interface NamesBehind {
  /** As `fd_readdir` gives them, on the stage until the next call. */
  readonly entries: Uint8Array
  readonly last: NameSeen
  readonly isOver: boolean
}
/** What a part of a save took. */
interface Part {
  readonly records: Int32Array
  readonly isLast: boolean
}

export class DiskCore {
  private readonly calls: DiskCalls
  private readonly caller: number
  /** What a call is given, and the longer part of what it answers. */
  readonly stage: Int32Array
  private readonly stageBytes: Uint8Array
  /** What a call says about the stage. */
  private readonly said: Int32Array
  private readonly pages: number
  /** `core` is an instance with the number of the disk Worker. */
  constructor(readonly core: RustCore) {
    const { modules, around, worker, kernel } = core
    this.calls = kernel as unknown as DiskCalls
    this.caller = core.caller(0)
    this.pages = around.at.pages
    const { buffer, byteOffset } = areaOf(modules, around.at, worker)
    this.stage = new Int32Array(buffer, byteOffset + AREA.DISK_STAGE, STAGE_WORDS)
    this.stageBytes = new Uint8Array(buffer, this.stage.byteOffset, AREA.DISK_STAGE_BYTES)
    this.said = new Int32Array(buffer, byteOffset + AREA.OUT, TAKEN_PART.WORDS)
  }
  /** Makes a call again until it has got the lock. One that fails gives it back. */
  private made(call: () => number): number {
    return this.core.whole(() => {
      for (;;) {
        const answer = call()
        if (answer !== Answer.BUSY) return answer
        this.core.around.awaitLock()
      }
    })
  }

  /** Wakes everybody who waits for the disk. */
  answered(): void {
    this.made(() => this.calls.disk_answered(this.caller))
  }
  /** See `Changes`. */
  listen(isSaving: boolean, looksAgain: boolean): boolean {
    const [saving, again] = [Number(isSaving), Number(looksAgain)]
    return this.made(() => this.calls.listen_for_change(this.caller, saving, again)) !== 0
  }

  /**
   * Takes the next part of what programs have changed, after `before` others. Between two parts the tree doesn't have all that was
   * taken, so nothing else may be done with the disk then.
   */
  takePart(before: number, names: Listed): Part {
    const isLast = this.made(() => this.calls.take_changed(this.caller, before)) === Answer.DONE
    const listed = this.said[TAKEN_PART.LISTED]!
    for (let at = STAGE_WORDS - LISTED; at >= STAGE_WORDS - listed * LISTED; at -= LISTED)
      names.list(this.stage[at + 1]!, this.stage[at + 2]!, this.stage[at]!)
    return { records: this.stage.slice(0, this.said[TAKEN_PART.RECORDS]), isLast }
  }
  /** The pages that the last part has left to be written, in the order in which they were changed first. */
  frozen(): Copy[] {
    const copies: Copy[] = []
    for (let next = this.said[TAKEN_PART.FROZEN]!; next !== 0;) {
      const count = this.made(() => this.calls.frozen_pages(this.caller, next))
      if (copies.length + count > this.pages) throw new Error("more pages to write than there are")
      for (let at = 0; at < count * FROZEN; at += FROZEN) {
        const [page, file, index] = this.stage.subarray(at, at + FROZEN) as unknown as PageWords
        copies.push({ page, file, index })
      }
      next = this.said[TAKEN_PART.FROZEN]!
    }
    return copies
  }
  /** These pages are where `blocks` says, or could not be written, and are changed ones again. */
  settle(copies: readonly Copy[], blocks?: Int32Array): void {
    for (let from = 0; from < copies.length; from += SETTLED_AT_ONCE) {
      const some = copies.slice(from, from + SETTLED_AT_ONCE)
      for (const [i, { page }] of some.entries()) {
        this.stage[i * SETTLED] = page
        this.stage[i * SETTLED + 1] = blocks?.[from + i] ?? 0
      }
      this.made(() => this.calls.settle_pages(this.caller, some.length))
    }
  }

  /** Looks at pages behind `hand`, and lets those go that are saved and that nobody has used since the last look. */
  letPagesGo(hand: number, most: number, enough: number): PagesGone {
    const seen = this.made(() => this.calls.let_pages_go(this.caller, hand, most, enough))
    return {
      seen,
      hand: this.said[PAGES_GONE.HAND]!,
      gone: this.said[PAGES_GONE.GONE]!,
      aside: this.stage.slice(0, this.said[PAGES_GONE.ASIDE]),
      kept: this.said[PAGES_GONE.KEPT]!,
    }
  }
  /** For each page that `letPagesGo` has named, where its bytes are now, or 0 when it has to stay. Answers the places that nobody needs. */
  settleAside(places: Int32Array): Int32Array {
    this.stage.set(places)
    const unwanted = this.made(() => this.calls.settle_aside(this.caller, places.length))
    return this.stage.slice(0, unwanted)
  }
  /** Takes pages for those of a file in memory that have a place, from `first` on. Or -errno. */
  expectAside(inode: number, first: number, most: number): readonly PlaceExpected[] | number {
    const count = this.made(() => this.calls.expect_aside(this.caller, inode, first, most))
    if (count < 0) return count
    return Array.from({ length: count }, (_, i) => ({
      page: this.stage[i * EXPECTED]!,
      place: this.stage[i * EXPECTED + 2]!,
    }))
  }
  /** These have their bytes. Answers the places of those that are in the file now. The stage has to be as `expectAside` has left it. */
  asideArrived(inode: number): Int32Array {
    return this.stage.slice(
      0,
      this.made(() => this.calls.aside_arrived(this.caller, inode)),
    )
  }
  /** Those of these places that no file names any more. `isFirst` begins a new round through all of them. */
  whichAreLost(kept: readonly Kept[], isFirst: boolean): Int32Array {
    let at = 0
    for (const { row, index, place } of kept) {
      this.stage[at++] = row
      this.stage[at++] = index
      this.stage[at++] = place
    }
    const lost = this.made(() =>
      this.calls.which_are_lost(this.caller, kept.length, Number(isFirst)),
    )
    return this.stage.slice(0, lost)
  }
  /** Takes pages for those of a file that are only on disk, from `first` on. Or -errno. */
  expectPages(inode: number, first: number, most: number): PagesExpected | number {
    const count = this.made(() => this.calls.expect_pages(this.caller, inode, first, most))
    if (count < 0) return count
    const { said } = this
    return {
      inode,
      first,
      file: said[PAGES_EXPECTED.FILE_NUMBER]!,
      block: said[PAGES_EXPECTED.BLOCK]!,
      map: said[PAGES_EXPECTED.MAP]!,
      pages: this.stage.slice(0, count),
    }
  }
  /** The first `count` have their bytes. Answers how many of these the file still wants. All others are free again. */
  pagesArrived({ inode, file, first, block }: PagesExpected, count: number): number {
    return this.made(() => this.calls.pages_arrived(this.caller, inode, file, first, block, count))
  }
  /** A page of the map of a file. 0, or -errno. */
  putMap({ inode, file, map }: PagesExpected, entries: Int32Array): number {
    this.stage.set(entries)
    return this.made(() => this.calls.put_map(this.caller, inode, file, map))
  }

  /** Whether the names of a directory still have to come: 1, 0, or -errno when there is no room for so many. */
  expectNames(inode: number, file: number, { inodes, entries }: Readonly<FreeRows>): number {
    return this.made(() => this.calls.expect_names(this.caller, inode, file, inodes, entries))
  }
  /** The next `count` names are on the stage. The rows of their files are there then. 0, or -errno, and then none has come. */
  putNames(directory: number, count: number): number {
    return this.made(() => this.calls.put_names(this.caller, directory, count))
  }
  /** One name on the stage joins the directory before the next candidate for eviction. */
  putOneName(row: number, file: number, before: NameSeen, missing = false): number {
    return this.made(() =>
      this.calls.put_one_name(this.caller, row, file, before.entry, before.cookie, Number(missing)),
    )
  }
  /** Look at a bounded part of the directory, and say which name is next. */
  letSomeGo(
    row: number,
    file: number,
    keep: number,
    from: NameSeen,
    left: number,
    most: number,
    wanted: FreeRows,
  ): { looked: number; next: NameSeen; made: FreeRows } {
    const looked = this.made(() =>
      this.calls.let_some_go(
        this.caller,
        row,
        file,
        keep,
        from.entry,
        from.cookie,
        left,
        most,
        wanted.inodes,
        wanted.entries,
      ),
    )
    const next = { entry: this.stage[0]!, cookie: this.stage[1]! }
    return { looked, next, made: this.freeRows() }
  }
  /** They have all come. False when nobody needs them any more. */
  namesThere(inode: number, file: number): boolean {
    return this.made(() => this.calls.names_there(this.caller, inode, file)) !== 0
  }
  /** Lets the names of a directory leave memory with their files: what has become of it, as `Leaving`, and how many rows are free now. */
  letNamesGo(inode: number, file: number, keep: number): { leaving: number; made: FreeRows } {
    const leaving = this.made(() => this.calls.let_names_go(this.caller, inode, file, keep))
    return { leaving, made: this.freeRows() }
  }
  /** The same for a file of which no name is in memory. */
  letFileGo(inode: number, file: number): number {
    return this.made(() => this.calls.let_file_go(this.caller, inode, file))
  }
  /** How many rows are free. It counts no further than to `most`. */
  countFreeRows({ inodes, entries }: Readonly<FreeRows>): FreeRows {
    this.made(() => this.calls.count_free_rows(this.caller, inodes, entries))
    return this.freeRows()
  }
  private freeRows(): FreeRows {
    const { said } = this
    return { inodes: said[FREE_ROWS.INODES]!, entries: said[FREE_ROWS.ENTRIES]! }
  }
  /** A name of a file in memory is gone from the disk. False when it has to stay for now. */
  loseSavedName(inode: number, file: number): boolean {
    return this.made(() => this.calls.lose_saved_name(this.caller, inode, file)) !== 0
  }

  /** The same size limit that the kernel uses when adding a new name. */
  nameTablePages(pages: number): number {
    return this.calls.name_table_pages(pages)
  }
  /**
   * Takes free pages for the table of a directory, `pages` and one that has their numbers. Answers which one that is, or -errno when
   * there are not enough. Nobody else uses them until `awayThere` or `giveAwayUp`.
   */
  expectAway(pages: number): number {
    return this.made(() => this.calls.expect_away(this.caller, pages))
  }
  /** They are filled, and from now on the table of this directory. False when nobody needs it any more. */
  awayThere(inode: number, file: number, names: number): boolean {
    return this.made(() => this.calls.away_there(this.caller, inode, file, names)) !== 0
  }
  giveAwayUp(): void {
    this.made(() => this.calls.give_away_up(this.caller))
  }
  /** As `Leaving`. With `keep`, -EAGAIN when all resident names can leave first. */
  letAwayGo(inode: number, file: number, keep?: number): number {
    return this.made(() =>
      this.calls.let_away_go(this.caller, inode, file, Number(keep !== undefined), keep ?? 0),
    )
  }
  /** The cookies of those names with this hash that are only on the disk, as the table of the directory has them. */
  findAway(inode: number, file: number, hash: number): Int32Array {
    const count = this.made(() => this.calls.find_away(this.caller, inode, file, hash))
    return this.stage.slice(0, count)
  }
  /**
   * What a listing shows of these names that the tree has, on the stage as `LISTED_NAME`. False when the directory has no table any
   * more.
   */
  whichAreListed(inode: number, file: number, names: readonly NameListed[]): boolean {
    for (const [i, { hash, cookie }] of names.entries()) {
      const at = i * LISTED_NAME.WORDS
      this.stage[at + LISTED_NAME.HASH] = hash
      this.stage[at + LISTED_NAME.COOKIE] = cookie
    }
    const { length } = names
    return this.made(() => this.calls.which_are_listed(this.caller, inode, file, length)) !== 0
  }
  /** Names behind `cookie` that are in memory, from the one behind `seen` on. It looks at `most`, or until these are more than `room` bytes. */
  namesBehind(
    { row, file, cookie }: Omit<Listing, "load">,
    seen: NameSeen,
    { room, most }: { readonly room: number; readonly most: number },
  ): NamesBehind {
    const { entry, cookie: last } = seen
    const bytes = this.made(() =>
      this.calls.names_behind(this.caller, row, file, cookie, entry, last, room, most),
    )
    const { said } = this
    return {
      entries: this.stageBytes.subarray(0, bytes),
      last: { entry: said[NAMES_LOOKED.ENTRY]!, cookie: said[NAMES_LOOKED.COOKIE]! },
      isOver: said[NAMES_LOOKED.IS_OVER] !== 0,
    }
  }
  /** These entries are the answer to the question in this row of `LOADS`. False when there is no page for them now. */
  putAnswer(load: number, entries: Uint8Array): boolean {
    this.stageBytes.set(entries)
    return this.made(() => this.calls.put_answer(this.caller, load, entries.length)) !== 0
  }
  /** The pages of answers that nobody waits for are free again. Answers how many others will be, once those who wait have read them. */
  takeAnswersBack(): number {
    return this.made(() => this.calls.take_answers_back(this.caller))
  }
}
type PageWords = readonly [page: number, file: number, index: number]

class ChangesInRust implements Changes {
  constructor(
    private readonly core: DiskCore,
    private readonly names: Listed,
  ) {}
  take(): { records: Int32Array[]; copies: Copy[] } {
    const records: Int32Array[] = []
    for (let part = this.next(records); !part.isLast; part = this.next(records));
    return { records: records.filter(({ length }) => length > 0), copies: this.core.frozen() }
  }
  private next(records: Int32Array[]): Part {
    const part = this.core.takePart(records.length, this.names)
    records.push(part.records)
    return part
  }
  thaw(copies: readonly Copy[], blocks: Int32Array): void {
    this.core.settle(copies, blocks)
  }
  putBack(copies: readonly Copy[]): void {
    this.core.settle(copies)
  }
  listen(isSaving: boolean, looksAgain: boolean): boolean {
    return this.core.listen(isSaving, looksAgain)
  }
}

/** The helpers of a disk whose Worker has an instance of the module. */
export const inRust =
  (core: DiskCore, overrides?: Partial<NameLimits>): MakeHelpers =>
  (given) => {
    const memory = new MemoryInRust(core, given)
    const cache = new PagesInRust(core, given, memory)
    const { pages, inodes } = given.at
    const limits = { ...limitsFor(pages, inodes, core.nameTablePages(pages)), ...overrides }
    const names = new NamesInRust(core, given, cache, limits)
    return {
      changes: new ChangesInRust(core, names),
      names,
      cache,
      memory,
      listings: new ListingsInRust(core, given, cache, limits),
    }
  }

/** What the disk Worker does in the tables that programs use too. */
export interface DiskParts {
  readonly core: RustCore
  readonly make: MakeHelpers
  /** Wakes everybody who waits for the disk. */
  readonly answered: () => void
}

/** Linking a disk instance does not touch the tables. Call the result only once the Worker may use its area. */
export function diskFrom(
  modules: CoreModules,
  around: TableOwner,
  sim: Imports = {},
): () => DiskParts {
  const area = areaOf(modules, around.at, around.worker)
  const instance = new RustCore(modules, around, sim, area)
  return () => {
    // The previous Worker may have ended halfway through a call.
    area.fill(0)
    // A host-side unlock must serve the same terminal notes as an unlock inside Rust.
    around.mutex.onDropped = () => instance.lookAfter()
    const core = new DiskCore(instance)
    return { core: instance, make: inRust(core), answered: () => core.answered() }
  }
}
