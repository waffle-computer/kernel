/** A program that changes files which the page has open, and ends somewhere in the middle. Then the page looks at them. */
import type { Checked } from "../../lock/changes.ts"

export enum Does {
  /** Opens the file at `path`, and makes it when it isn't there. The next `WRITE`, `CUT`, `EMPTY` and `CLOSE` are about this one. */
  OPEN = 1,
  /** Writes so much that the file needs more pages. */
  WRITE = 2,
  /** Leaves only a few bytes of it. */
  CUT = 3,
  /** Leaves none, in steps as a program does it for a long file. */
  EMPTY = 4,
  CLOSE = 5,
  UNLINK = 6,
  /** The file at `path` gets the name `to`. The one that had it loses it. */
  RENAME = 7,
  /** The page hears that the program has come so far. */
  TELL = 8,
}
export interface Step {
  readonly does: Does
  readonly path?: string
  readonly to?: string
}
export interface OpenFilesPlan extends Checked {
  readonly steps: readonly Step[]
  /**
   * How often the page keeps `LATE` to bring its contents, as `Pending.bringContents` does for a program that has asked for them. Some
   * programs may have asked before the file lost its name. Before the second time the page hears that nobody can find the file any
   * more and closes it, as after `Pending.look`.
   */
  readonly keeps: 0 | 1 | 2
  /** The program may end anywhere. Otherwise it ends by itself. */
  readonly ends: boolean
  /** The page closes all that it has open after its look. Otherwise that is still there when the run is over. */
  readonly closes: boolean
}

/** The page's process has these open all the time, under the descriptors 0 and 1. The program inherits both. */
export const [KEPT, OTHER] = ["/kept", "/other"] as const
export const OPEN_FILES = [KEPT, OTHER] as const
/** Not there at first. */
export const NEW = "/new"
/** A file whose contents are elsewhere. Nobody has it open at first. */
export const LATE = "/late"
export const PATHS = [KEPT, OTHER, NEW, LATE] as const

export const [VICTIM, PAGE] = [0, 1] as const
/** The page's process has the first row. */
export const [SHELL_SLOT, SLOT] = [0, 1] as const

export enum N {
  /** The program begins with step `a`, and is through with it. */
  DOES = 1,
  DONE = 2,
  /** Its process is about to end, and has ended. */
  ENDS = 3,
  GONE = 4,
  /** What it was cut off in is put back by itself. */
  TIDIED = 5,
  /** The page has undone or finished what the program left, `a` words, and has buried it. */
  BURIED = 6,
  /** It has looked at an open file: at descriptor `a`, or at the one that it keeps when that is `KEEPS`. */
  SAW_OPEN = 7,
  /** It has looked at the path with the number `a`, and there was a file when `b` is 1. */
  SAW_PATH = 8,
  /** It keeps the file of row `b`, which has `a` names left. */
  KEEPS = 9,
  /** That file waits for these contents no longer. */
  KEEPS_NOTHING = 10,
  /** The core says that the tables contradict each other: the place `a` and the row `b`. */
  BROKEN = 11,
  /** The page closes what it keeps, because it was told to, and has closed it. */
  CLOSES = 12,
  CLOSED = 13,
}
/** Stands for the file that the page keeps where a note names a descriptor. */
export const KEPT_ONE = -1
