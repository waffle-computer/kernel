/**
 * What the disk Worker does in the tables, with the core in Rust. TypeScript says when and what, reads and writes the file, and has
 * the tree and the log. Each call of the module here is one stretch for which it needs the lock.
 */
import type { MakeHelpers } from "../../store/disk/helpers.ts"
import { type Changes, type Copy, MemoryPages, MemoryPlaces } from "../core.ts"
import { AREA, FREE_ROWS, PAGES_EXPECTED, PAGES_GONE, TAKEN_PART } from "./area.ts"
import type { RustCore } from "./core.ts"
import { type FreeRows, NamesInRust } from "./disk-names.ts"
import { PagesInRust } from "./disk-pages.ts"
import { Answer } from "./shared-numbers.ts"
import { areaOf } from "./tables.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
const STAGE_WORDS = AREA.DISK_STAGE_BYTES / WORD_BYTES
/** Words of a row for the lists of names: which lists, the file and its row. */
const LISTED = 3
/** Of a page that has to be written: the page, its file and its place there. */
const FROZEN = 3
/** Of one that is done: the page and its block. */
const SETTLED = 2
/** So many pages are done in one stretch. Then programs have a turn. */
const SETTLED_AT_ONCE = 1024

/** What the module offers to the disk Worker. It answers one number. The rest is on this Worker's stage. */
interface DiskCalls {
  disk_answered(caller: number): number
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
  put_map(caller: number, inode: number, file: number, map: number): number
  expect_names(caller: number, inode: number, file: number, rows: number, entries: number): number
  put_names(caller: number, directory: number, count: number): number
  names_there(caller: number, inode: number, file: number): number
  let_names_go(caller: number, inode: number, file: number, keep: number): number
  let_file_go(caller: number, inode: number, file: number): number
  count_free_rows(caller: number, rows: number, entries: number): number
  lose_saved_name(caller: number, inode: number, file: number): number
}
/** Whoever has to know on which lists the disk Worker has a file. */
export type Listed = Pick<NamesInRust, "list">
/** Pages that have left memory. */
interface PagesGone {
  /** The page at which the call has looked last, and at how many. */
  readonly hand: number
  readonly seen: number
  /** So many of saved files have left. */
  readonly gone: number
  /** These are of files in memory, so somebody has to keep their bytes first. */
  readonly aside: Int32Array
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
  /** What a call says about the stage. */
  private readonly said: Int32Array
  private readonly pages: number
  /** `core` is an instance with the number of the disk Worker. */
  constructor(private readonly core: RustCore) {
    const { modules, around, worker, kernel } = core
    this.calls = kernel as unknown as DiskCalls
    this.caller = core.caller(0)
    this.pages = around.at.pages
    const { buffer, byteOffset } = areaOf(modules, around.at, worker)
    this.stage = new Int32Array(buffer, byteOffset + AREA.DISK_STAGE, STAGE_WORDS)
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
      const count = this.calls.frozen_pages(this.caller, next)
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
    }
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
}
type PageWords = readonly [page: number, file: number, index: number]

/** `Changes` with the core in Rust. */
class ChangesInRust implements Pick<Changes, "take" | "thaw" | "putBack"> {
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
}

/** The helpers of a disk whose Worker has an instance of the module. The pages of volumes in memory are still TypeScript's. */
export const inRust =
  (core: DiskCore): MakeHelpers =>
  (given) => {
    const { w, at, locked, places } = given
    const memory = new MemoryPages(w, at, locked, new MemoryPlaces(places))
    const names = new NamesInRust(core, given)
    return {
      changes: new ChangesInRust(core, names),
      names,
      cache: new PagesInRust(core, given, memory),
      memory,
    }
  }
