/** What the disk Worker does in the tables that programs use too, in four parts that need each other. */
import { Changes, MemoryPages, NameCache, PageCache, type SharedLock } from "../../kernel/core.ts"
import type { Layout } from "../../kernel/tables/store.ts"
import { MemoryPlaces } from "../cache/memory-places.ts"
import type { DiskFile } from "./disk-file.ts"
import type { Index } from "./index.ts"

/** What they get from the disk that they belong to. */
export interface Given {
  readonly w: Int32Array
  readonly at: Layout
  readonly lock: SharedLock
  /** Runs its argument with the lock held, on the disk's own clock. */
  readonly locked: <T>(work: () => T) => T
  readonly index: Index
  readonly file: DiskFile
  /** Pages of volumes in memory that this Worker keeps when the cache has no room. */
  readonly places: number
  /** The tree has everything that was taken from memory. */
  readonly isTreeCurrent: () => boolean
}
export interface Helpers {
  /** What programs have changed since the last save. */
  readonly changes: Pick<Changes, "take" | "thaw" | "putBack">
  /** Names that are saved can leave memory too, a directory at a time. */
  readonly names: Readonly<Pick<NameCache, "bring" | "tidy" | "loseName" | "brought" | "evicted">>
  /** Pages that are saved can leave memory, and come back when a program needs them. */
  readonly cache: Readonly<
    Pick<PageCache, "makeRoom" | "hasRoom" | "load" | "evicted" | "loaded">
  > & {
    /** There would be more room, but some pages stay for programs that have asked for them and had no turn since. */
    readonly keepsSome?: boolean
  }
  /** The pages of volumes in memory that are not in the cache. */
  readonly memory: Readonly<Pick<MemoryPages, "step" | "places">>
}
export type MakeHelpers = (given: Given) => Helpers

export const inTypeScript: MakeHelpers = ({
  w,
  at,
  locked,
  index,
  file,
  places,
  isTreeCurrent,
}) => {
  const names = new NameCache(w, at, locked, index, isTreeCurrent)
  const memory = new MemoryPages(w, at, locked, new MemoryPlaces(places))
  return {
    changes: new Changes(w, at, locked, names),
    names,
    memory,
    cache: new PageCache(w, at, locked, file, index, memory),
  }
}
