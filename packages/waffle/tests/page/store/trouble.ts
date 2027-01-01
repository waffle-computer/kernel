/** What can be wrong with the browser's storage. A disk Worker with one of these names has it from its first line on. */
export const Trouble = {
  /** The browser gives this site no storage. */
  NO_DIRECTORY: "no directory",
  NO_HANDLES: "no handles",
  NO_VOLUME_LOCK: "no lock for the volume",
  NO_LIFE_LOCK: "no lock for the Worker's life",
  /** The first look at the storage fails. */
  LOOKUP_NOT_READABLE: "the lookup cannot be read",
  LOOKUP_ABORTED: "the lookup is aborted",
  LOOKUP_NO_ROOM: "the lookup has no room",
  /** The device fails at every read. Chromium says it like this. */
  UNREADABLE: "nothing can be read",
  /** Every flush fails once a program has written `LAST_WORDS`. */
  NO_FLUSH: "no flush from some moment on",
  /** The disk takes nothing from the moment on when `LAST_WORDS` should be saved, until the page says `go`. */
  FULL: "full from some moment on",
  /** The volume's file cannot get longer. */
  NO_GROWTH: "no more room",
  /** Every read takes long, until the page says `go`. */
  SLOW: "slow reads",
  /** Nothing is wrong. The reads of pages that begin with `LARGE_WORDS` are counted. */
  COUNTED: "counted reads",
  /** The disk Worker stops before a step of the start until the page says `go`. */
  PAUSE_ROOT: "pause at the root",
  PAUSE_LOCK: "pause at the lock",
  PAUSE_COMPARE: "pause when the root is compared",
  PAUSE_NAMES: "pause at the names of the files",
  PAUSE_NAMED: "pause after the name of a file",
  PAUSE_FILE: "pause at the file",
  PAUSE_OPEN: "pause when the file is opened",
  PAUSE_OPENED: "pause after the file opens with a known sign",
  PAUSE_OPENED_LATE: "pause after the file opens with a late sign",
  /** It stops once the browser has refused the file, because somebody else has it open. */
  PAUSE_HELD: "pause when the file is held",
  /** It stands still in a call for the file, where it hears nothing. */
  PAUSE_READ: "pause in the first read",
  PAUSE_SAVE: "pause in the last save",
  /** The call that closes the file, which Chromium may never finish after a clear. */
  PAUSE_CLOSE: "pause when the file is closed",
  /** Nothing stops. The page is told once the disk Worker has found the site's sign. */
  SIGN_FOUND: "the sign is found",
  /** Nothing stops. The disk Worker's first question for the sign reaches the browser only once the page says `go`. */
  SIGN_AFTER_GO: "the sign is asked for after go",
  /** Like `PAUSE_CLOSE`, and before that the browser takes long to tell the site's sign. */
  LATE_SIGN: "a late sign, and pause when the file is closed",
} as const
export type Trouble = (typeof Trouble)[keyof typeof Trouble]
/** Where a start may be when the site is cleared. */
export const PLACES = [
  Trouble.PAUSE_ROOT,
  Trouble.PAUSE_LOCK,
  Trouble.PAUSE_COMPARE,
  Trouble.PAUSE_NAMES,
  Trouble.PAUSE_NAMED,
  Trouble.PAUSE_FILE,
  Trouble.PAUSE_OPEN,
] as const

/** The file begins with them. */
export const LAST_WORDS = "from now on"
/** Every page of the large file of `while-busy.c` begins with them. */
export const LARGE_WORDS = "a page of the large file"

/** What a case knows of an error that the page got. */
export interface Told {
  readonly name: string
  readonly code: string | undefined
  readonly errno: number | undefined
  readonly message: string
}
/**
 * The first message to a disk Worker that stops. At a pause it sends whether it knows the sign, or nothing if unobserved.
 * With `SIGN_FOUND` it sends that once it has found the sign.
 * One with a full disk says when `LAST_WORDS` are saved. It hears nothing while it sleeps, so it looks whether `room` is 1.
 * One with slow or counted reads counts them in `reads`.
 */
export interface Gate {
  readonly gate: MessagePort
  readonly room: Int32Array
  readonly reads: Int32Array
}
/** What the Worker that looks after the files of a test can do. */
export const Deed = {
  NAMES: "names",
  /** A sum of all bytes of a volume. */
  SUM: "sum",
  /** Both root records are there in part. */
  TEAR: "tear",
  /** As a later version of the store would have written it. */
  RENEW: "renew",
  /** Has the file open until `RELEASE`, without the volume's lock. A tab that is just ending can do that. */
  HOLD: "hold",
  RELEASE: "release",
  /** Has the volume's lock until `UNLOCK`, which says whether nobody has taken it away before. */
  LOCK: "lock",
  UNLOCK: "unlock",
  /** Has all locks of a disk Worker with the volume whose page and file are gone, for good. Chromium can leave one after a clear. */
  LEAVE: "leave",
  /** The same, but the site still has the file. */
  LEAVE_FILE: "leave-file",
  /** Takes the volume from whoever has it, as one does that waits after a clear. */
  TAKE: "take",
  /** Deletes the volume's file, as a person can in the browser's tools. */
  DELETE: "delete",
  /** Remembers a directory, for `BREAK`. */
  STALE: "stale",
  /**
   * After the site's data were cleared: makes a file in the directory from before. Chromium before 161 then answers every
   * call that makes or opens a file with InvalidStateError, until the site is cleared again. A closing tab can do that.
   * Says whether it is so now.
   */
  BREAK: "break",
} as const
export type Deed = (typeof Deed)[keyof typeof Deed]
export interface Order {
  readonly deed: Deed
  readonly volume: string
}
