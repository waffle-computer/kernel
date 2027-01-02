/**
 * Where a path leads that must not leave a folder. The kernel's own lookup begins at the root of everything, and `..` and
 * links lead it anywhere. So this goes name by name, as Linux does for `openat2` with `RESOLVE_IN_ROOT` and
 * `RESOLVE_NO_XDEV`: the folder is the root of the path and of every link in it, and no name leads into another volume.
 *
 * The page starts as root unless the caller chooses program permissions. It stays root behind a link only when
 * nobody else can have put it there. The link belongs to root,
 * and so do all directories on the way to it, which others cannot change. That is so for `/bin`, for example, when it leads
 * to `/usr/bin`. Behind any other link the page is the programs' user, because it can lead to what belongs to the system.
 *
 * The core does this, see `core/src/rooted.rs`. The page looks with `walk-in-rust.ts`, and the call that makes a change gets what was
 * found, and does nothing when it finds something else.
 */
export const UP = ".."

export const Links = {
  /** One that begins with a slash begins at the folder. */
  FOLLOWED: "followed",
  /** Only those that begin where they are. */
  RELATIVE: "relative",
  NONE: "none",
} as const
export type Links = (typeof Links)[keyof typeof Links]

/** What a caller wants of the last name of a path. */
export const End = {
  /** The file, also behind a link. */
  FILE: "file",
  /** What has the name, also when that is a link. */
  ITSELF: "itself",
  /** The same, to give the name to something else or take it away. */
  NAME: "name",
} as const
export type End = (typeof End)[keyof typeof End]

/** Where paths begin, and what they may do. */
export interface Start {
  /** The row of the folder. */
  readonly row: number
  /** Its number, which does not change. */
  readonly ino: number
  readonly links: Links
  /** For whom the page acts there. */
  readonly user: number
  /** The one that no path may leave. Without it, paths lead from one volume into the next. */
  readonly volume?: number
  /** Only as long as the folder is where it was when the path began. */
  readonly keepsName?: boolean
  /** What `Head.MOVED` was when it was seen there. */
  readonly moved?: number
}

/** Its names, the last one first. */
export const stepsOf = (path: string): string[] => path.split("/").filter(Boolean).toReversed()
