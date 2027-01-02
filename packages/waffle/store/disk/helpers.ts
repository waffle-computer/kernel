/** What the disk Worker does in the tables that programs use too, in five parts that need each other. */
import type { Copy } from "../../kernel/tables/disk.ts"
import type { Layout } from "../../kernel/tables/store.ts"
import type { MemoryPlaces } from "../cache/memory-places.ts"
import type { DiskFile } from "./disk-file.ts"
import type { Index } from "./index.ts"
import type { NamesInMemory } from "./sweep.ts"

/** What they get from the disk that they belong to. */
export interface Given {
  readonly w: Int32Array
  readonly at: Layout
  readonly index: Index
  readonly file: DiskFile
  /** Pages of volumes in memory that this Worker keeps when the cache has no room. */
  readonly places: number
  /** The tree has everything that was taken from memory. */
  readonly isTreeCurrent: () => boolean
}
/** What programs have changed since the last save. */
export interface Changes {
  /** Takes everything that changed off the lists, as records and pages. The pages stay as they are until they are copied. */
  take(): { records: Int32Array[]; copies: Copy[] }
  /** The copies are written: programs may change these pages in place again, and they may leave memory. */
  thaw(copies: readonly Copy[], blocks: Int32Array): void
  /** The copies could not be written: these pages count as changed again. */
  putBack(copies: readonly Copy[]): void
  /**
   * From now on the first change that would be lost with this memory wakes the disk Worker. True when there is one already, and then
   * nothing wakes it. It looks at the files when no program is changing anything. `isSaving`: a save is not over, see `isSaveOpen`.
   * `looksAgain`: soon, and without being woken. Then a file without a name, which a program may change all the time, wakes this Worker
   * only once.
   */
  listen(isSaving: boolean, looksAgain: boolean): boolean
}
/** Names that are saved can leave memory together or one at a time. */
export interface NameCache extends NamesInMemory {
  /** Loads of whole directories or single names from disk. */
  readonly brought: number
  /** Evictions of whole directories, batches of names or directory tables. */
  readonly evicted: number
  /** Brings a whole directory, just its table or the names with the requested hash. 0, or -errno. */
  bring(row: number, first?: number, hash?: number, afterSave?: boolean): number
  /** A listing also makes the directory one of those most recently asked for. */
  asked(row: number): void
  /** After a commit: lets directories leave when little of the tables is free. */
  tidy(): void
}
/** Pages that are saved can leave memory, and come back when a program needs them. */
export interface PageCache {
  /** Pages that left memory, and that came from disk. */
  readonly evicted: number
  readonly loaded: number
  /** There would be more room, but some pages stay for programs that have asked for them and had no turn since. */
  readonly keepsSome: boolean
  /** Lets saved pages and those of files in memory go when few are free, or fewer than `wanted`. */
  makeRoom(wanted?: number): void
  /** Whether that many pages are free, after some have left. */
  hasRoom(pages: number): boolean
  /** One contiguous run after makeRoom, with any maps it needs. 0, or -errno. */
  load(ino: number, first: number, wanted: number): number
}
/** The pages of volumes in memory that are not in the cache. */
export interface MemoryPages {
  readonly places: MemoryPlaces
  /** Looks through some places for lost ones, if there are enough of them. False when there is nothing to do. */
  step(): boolean
}
/** What a listing shows of a directory of which only some names are in memory. */
export interface Listings {
  /**
   * Answers the question in the row `load` of `LOADS`: what is behind this cookie in the directory in `row`. 0, or -errno. `ENOSPC` only
   * while the pages for that have answers that others still have to read.
   */
  answer(load: number, row: number, cookie: number): number
}
export interface Helpers {
  readonly changes: Changes
  readonly names: NameCache
  readonly cache: PageCache
  readonly memory: MemoryPages
  readonly listings: Listings
}
export type MakeHelpers = (given: Given) => Helpers
