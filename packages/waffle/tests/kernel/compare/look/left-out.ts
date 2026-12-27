/**
 * Words of the tables that a wrong value could have without the view or a rule saying so. Each has its reason here, and
 * `../noticed.ts` finds those that have none. A table and a field are called as in `fields.ts`.
 */
import { OpenFlag } from "../../core.ts"
import { LASTING } from "./files.ts"

type Of<T> = Readonly<Record<string, Readonly<Record<string, T>>>>

const HINT = "says only where to look first, and whoever looks there checks what is there"
const COUNTED = "counts how much work it was, for a report"
const MARK = "a rule finds what is above it, and a higher one only takes longer"
const GONE = "is looked at no more, and the disk only hears which place it had in which directory"
const NEVER_GIVEN = "a number that no file ever gets is missed by nobody"

/** Nobody has to notice any value. */
export const LEFT_OUT: Of<string> = {
  system: {
    NextPid: HINT,
    FileHint: HINT,
    PipeHint: HINT,
    Deaths: COUNTED,
    Uses: "gives a Worker its next `Used`, and that is in the view",
    ProcHigh: MARK,
  },
  process: { FdHigh: MARK },
  watching: { High: "a watch above it is not in the view, and a higher one only takes longer" },
  handle: {
    DIR_AT:
      "is a hint for a directory, and the name by which any other file was opened is in the view",
  },
  "removed name": { LENGTH: GONE, HASH: GONE, NEXT: GONE, PREVIOUS: GONE, BUCKET_NEXT: GONE },
  page: { USED: "tells the disk Worker which pages to keep, and all of them come back" },
  store: {
    LATEST: "makes the next change a nanosecond later, and that change has its time in the view",
    WORK_AT: "is for the message when the lock was misused",
    PLACES_LOST: "says about how many there are, and the disk Worker looks for them itself",
    DISK_IDLE: "a wrong one wakes the disk Worker once more, and whether it was woken is told",
  },
  undo: { Note: "means something only after a stop, and `written.ts` stops at each step" },
}
/** Nobody has to notice a value that is higher than the right one. */
export const MAY_BE_HIGHER: Of<string> = {
  system: { ScreenWake: "any other value wakes the page" },
  store: {
    NEXT_FILE: NEVER_GIVEN,
    NEXT_MEMORY_FILE: NEVER_GIVEN,
    DISK_WAKE: "any other value wakes the disk Worker",
    SYNC_WANT: "any value above `SYNC_DONE` asks for it",
  },
}

/** What another value is in a field where not every number means something else. */
export interface Meaning {
  readonly isOther: (one: number, two: number) => boolean
  readonly another: (value: number) => number
}
/** Of a time in nanoseconds. The changes of one call follow each other by one, so only another millisecond is another time. */
const NS_PER_MS = 1_000_000
const TIME: Meaning = {
  isOther: (one, two) => one !== two,
  another: (low) => (low + NS_PER_MS) | 0,
}
/** The same in milliseconds, a double of two words. */
const DOUBLE_TIME: Meaning = { ...TIME, another: (low) => (low + 2 ** 13) | 0 }
/** A word that is 0 or not. */
const IS_SET: Meaning = {
  isOther: (one, two) => (one === 0) !== (two === 0),
  another: (value) => (value === 0 ? 1 : 0),
}
export const MEANINGS: Of<Meaning> = {
  process: { Suspended: IS_SET },
  pipe: { State: IS_SET },
  terminal: { State: IS_SET },
  command: { STARTED: DOUBLE_TIME },
  inode: {
    ATIME: TIME,
    MTIME: TIME,
    CTIME: TIME,
    // The time of its contents, for a file.
    FIRST: TIME,
  },
  handle: {
    FLAGS: {
      isOther: (one, two) => ((one ^ two) & LASTING) !== 0,
      another: (flags) => flags ^ OpenFlag.APPEND,
    },
  },
}
