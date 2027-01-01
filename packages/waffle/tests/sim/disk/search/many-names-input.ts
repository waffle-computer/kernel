import type { Sizes } from "../../../../kernel/tables/store.ts"

/** What happens next. */
export const NamesAct = {
  // A program does this.
  LOOK: "look at",
  WRITE: "write",
  REMOVE: "remove",
  RENAME: "rename",
  LINK: "link",
  MAKE_FOLDER: "make the folder",
  REMOVE_FOLDER: "remove the folder",
  /** It opens a file or a folder and keeps it, instead of the one before. */
  KEEP: "keep open",
  READ_KEPT: "read what is open",
  WATCH: "watch",
  UNWATCH: "stop watching",
  /** It asks for some names of a folder, and goes on there the next time. */
  LIST: "list some of",
  MOUNT: "mount on",
  UNMOUNT: "unmount",
  SYNC: "sync",
  /** It ends while it waits, and another one begins. */
  END: "end",
  // The disk does this.
  /** From now on nobody gets an answer. */
  BE_LATE: "be late",
  ANSWER: "answer",
  PUT_DOWN: "make room",
  STEPS: "go on with the tree",
  FILL_UP: "be full",
  HAVE_ROOM: "have room",
  CUT_POWER: "lose its power",
} as const
export type NamesAct = (typeof NamesAct)[keyof typeof NamesAct]

/** What an act doesn't need is ignored. */
export interface PlainStep {
  readonly act: NamesAct
  readonly program: number
  readonly folder: string
  readonly name: string
  readonly toFolder: string
  readonly toName: string
  /** What a file says from then on, or how many of something. */
  readonly value: number
}
/** What a program does while the disk Worker is at work, after so many pauses of that one. */
export interface Beside {
  readonly after: number
  readonly step: PlainStep
}
export interface NamesStep extends PlainStep {
  readonly beside: readonly Beside[]
}
export interface ManyNamesInput {
  /** So many names are in `FILLED` from the start. */
  readonly filled: number
  /** The same for `LARGE`. They can be more than the tables have rows. */
  readonly large: number
  readonly steps: readonly NamesStep[]
}

/** One row of the files is for no file. */
export const ROWS = 64
/** Of the volume under test. Only the rows of files are few. */
export const SMALL: Sizes = { inodes: ROWS, dentries: 2048, handles: 32, pages: 256 }
/** Of whoever makes the volume, and looks at what a power cut leaves. */
export const AMPLE: Sizes = { inodes: 1024, dentries: 8192, handles: 32, pages: 512 }

export const PROGRAMS = 2
export const TOP = "/"
export const FILLED = "/a"
export const LARGE = "/large"
/** Where somebody mounts something. */
export const MOUNT_POINT = "/m"
/** There from the start. Each can get another name or go, and its name can come back. */
export const START_FOLDERS = [FILLED, "/a/b", "/c", LARGE, MOUNT_POINT] as const
export const FOLDERS = [TOP, ...START_FOLDERS, "/a/b/d", "/c/d"] as const

/** Both have the same hash, so nothing but the names themselves tells them apart. */
export const SAME_HASH = ["n32697", "n1028031"] as const
/** Each takes as many rows of names as a name can. Some tens of them fill a whole answer of a listing. */
const LONG_NAMES = Array.from({ length: 3 }, (_, i) => `${i}-${"long-".repeat(50)}`)
/** What the files are called that a folder has from the start. */
export const startName = (number: number): string => `f${number}`
const NEW_NAMES = Array.from({ length: 12 }, (_, i) => `new${i}`)
/** Some of them are folders in some places. */
export const NAMES: readonly string[] = [...SAME_HASH, "a", "b", "c", "d", "large", "m"].concat(
  LONG_NAMES,
  NEW_NAMES,
  Array.from({ length: 12 }, (_, i) => startName(i)),
)
export const pathOf = (folder: string, name: string): string =>
  folder === TOP ? `${TOP}${name}` : `${folder}/${name}`
