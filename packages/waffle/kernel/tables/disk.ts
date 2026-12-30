import { END, Head, DIRECT_PAGES, MapPage, PAGE_WORDS } from "./store.ts"
const NO_ERROR = 0
const NOTHING_COMMITTING = 0

/** Programs have changed something since the last commit. */
export function isDirty(w: Int32Array): boolean {
  return (
    Atomics.load(w, Head.DIRTY_INODES) !== END ||
    Atomics.load(w, Head.DIRTY_DENTRIES) !== END ||
    Atomics.load(w, Head.DIRTY_PAGES) !== END
  )
}

/**
 * Everything that was changed is on the disk. A name that the last save could not write is in no list any more, and then
 * only `COMMITTING` says so. Whoever asks while others may change something has the lock.
 */
export function isSaved(w: Int32Array): boolean {
  return (
    Atomics.load(w, Head.SYNC_ERRNO) === NO_ERROR &&
    Atomics.load(w, Head.COMMITTING) === NOTHING_COMMITTING &&
    !isDirty(w)
  )
}

/** Something has happened after which the file may not be the site's any more, and the disk Worker hasn't looked yet. */
export function isInDoubt(w: Int32Array): boolean {
  return Atomics.load(w, Head.DOUBTS_SETTLED) !== Atomics.load(w, Head.FILE_DOUBTS)
}

/** Where a file is. The last four hold no files with names, and have no room. */
export enum RoomKind {
  DISK = 0,
  MEMORY = 1,
  COMPUTED = 2,
  PIPES = 3,
  SOCKETS = 4,
  TERMINALS = 5,
  OTHER = 6,
}

/**
 * In blocks of a page: how many there are, how many nothing uses, and how many programs can still fill. `files` and `freeFiles`
 * are the same for files, or 0 where their number has no limit of its own.
 */
export interface Room {
  kind: RoomKind
  blocks: number
  free: number
  available: number
  files: number
  freeFiles: number
  /** What the mount forbids, in the bits of `statvfs`. */ flags?: number
}

/** Consecutive pages that one load brings in, at most. */
export const LOAD_AHEAD = 64

/** Which map page names page `index` of a file. Those further on in a file have lower numbers. */
export function mapFor(index: number): number {
  const which = Math.floor((index - DIRECT_PAGES) / PAGE_WORDS)
  return which <= 0 ? MapPage.FIRST : MapPage.OTHERS - which + 1
}

/** The first page of a file that entry `entry` of a map page leads to. */
export function firstOf(map: number, entry = 0): number {
  if (map === MapPage.FIRST) return DIRECT_PAGES + entry
  return map === MapPage.MAPS
    ? DIRECT_PAGES + (entry + 1) * PAGE_WORDS
    : DIRECT_PAGES + (MapPage.OTHERS - map + 1) * PAGE_WORDS + entry
}

/** A changed page that has to be copied to disk. */
export interface Copy {
  readonly page: number
  readonly file: number
  readonly index: number
}
