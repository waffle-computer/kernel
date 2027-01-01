/** Programs that change files which the page has open, and end somewhere in the middle. Then the page looks at them. */
import { ROOT_INO } from "../../../../kernel/tables/files.ts"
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
  /** Frees what others have left, as after every call that may leave something. */
  REAP = 9,
  /** Does nothing for a while, in which the others go on. */
  REST = 10,
  /** Makes it longer without writing there. */
  EXTEND = 11,
  CHMOD = 12,
  /** Sets both of its times. */
  TIMES = 13,
  /** The file at `path` is also at `to` from then on. */
  LINK = 14,
  MKDIR = 15,
  RMDIR = 16,
}
export interface Step {
  readonly does: Does
  readonly path?: string
  readonly to?: string
}
/** As `System.kill` does it. In both ways the page waits for the proof that the Worker is gone before it touches what that one had. */
export interface Kill {
  /** The Worker hears that it has to stop. Otherwise it is stopped anywhere, as the browser does it. */
  readonly marks: boolean
  /** It still makes so many accesses once it is stopped, for instance to put its change back. */
  readonly goesOn?: number | undefined
}
export interface OpenFilesPlan extends Checked {
  /** What each program does. Each has a Worker of its own. */
  readonly programs: readonly (readonly Step[])[]
  /**
   * How often the page keeps `LATE` to bring its contents, as `Pending.bringContents` does for a program that has asked for them. Some
   * programs may have asked before the file lost its name. Before the second time the page hears that nobody can find the file any
   * more and closes it, as after `Pending.look`.
   */
  readonly keeps: 0 | 1 | 2
  /** The programs may end anywhere. Otherwise they end by themselves. */
  readonly ends: boolean
  /** The page ends the first program's Worker as soon as it can, and doesn't wait until that one ends by itself. */
  readonly kill?: Kill | undefined
  /** The page closes all that it has open after its look. Otherwise that is still there when the run is over. */
  readonly closes: boolean
}

/** The page's process has these open all the time, under the descriptors 0 and 1. The programs inherit both. */
export const [KEPT, OTHER] = ["/kept", "/other"] as const
export const OPEN_FILES = [KEPT, OTHER] as const
/** The numbers of the files. They are made in this order, before anything else, and no other file ever gets one of them. */
const FIRST_FILE = ROOT_INO + 1
const LATE_FILE = FIRST_FILE + OPEN_FILES.length
/** Not there at first. */
export const NEW = "/new"
/** A file whose contents are elsewhere. Nobody has it open at first. */
export const LATE = "/late"
/** The page names a file by its row. This one is checked when the file is made. */
export const LATE_ROW = 4
export const PATHS = [KEPT, OTHER, NEW, LATE] as const

/** A second name for a file, and a folder. Neither is there at first. */
export const [ALSO, FOLDER] = ["/also", "/folder"] as const

/** The first program. */
export const VICTIM = 0
export const pageOf = ({ programs }: OpenFilesPlan): number => programs.length
/** The page's process has the first row. */
export const SHELL_SLOT = 0
export const slotOf = (program: number): number => program + 1

export enum N {
  /** The program begins with step `a`, and is through with it. */
  DOES = 1,
  DONE = 2,
  /** Its process is about to end, and has ended. */
  ENDS = 3,
  GONE = 4,
  /** What it was cut off in is put back by itself. */
  TIDIED = 5,
  /** The page has undone or finished what program `b` left, `a` words, and has buried it. */
  BURIED = 6,
  /** It has looked at an open file and seen the one with the number `b`: at descriptor `a`, or `KEPT_ONE` for the one that it keeps. */
  SAW_OPEN = 7,
  /** It has looked at the path with the number `a`, and there was a file when `b` is 1. */
  SAW_PATH = 8,
  /** It keeps the file of row `b`, which has `a` names left. */
  KEEPS = 9,
  /** That file waits for these contents no longer. */
  KEEPS_NOTHING = 10,
  /** The core says that the tables contradict each other: the place `a` and the row `b`. */
  BROKEN = 11,
  /** The page closes what it keeps, because it was told to, and has closed it. Then the file of row `a` waits to be freed, or none. */
  CLOSES = 12,
  CLOSED = 13,
  /** The program has heard that its Worker has to stop. */
  STOPPED = 14,
}
/** Stands for the file that the page keeps where a note names a descriptor. */
export const KEPT_ONE = -1
/** The number of the file that the page has open there. */
export const fileOf = (fd: number): number => (fd === KEPT_ONE ? LATE_FILE : FIRST_FILE + fd)
