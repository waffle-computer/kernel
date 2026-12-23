/** Telling others about changes in the file store, for a kernel in which programs can watch files. */

/** What can happen to a file, with the bits that programs know from `inotify`. */
export enum Change {
  READ = 0x1,
  WRITTEN = 0x2,
  /** Its mode, its owner, its times or the number of its names. */
  ATTRIBUTES = 0x4,
  /** Closed by somebody who could write to it, or by somebody who could not. */
  CLOSED_WRITER = 0x8,
  CLOSED_READER = 0x10,
  OPENED = 0x20,
  MOVED_FROM = 0x40,
  MOVED_TO = 0x80,
  CREATED = 0x100,
  DELETED = 0x200,
  /** Nothing names or holds it any more. */
  GONE = 0x400,
  MOVED = 0x800,
}
/** In place of a name: only those who watch the file itself are told, and not those who watch its directory. */
export const ALONE = -1
/** What is told with the open file as the only hint at a name. */
export const OF_OPEN_FILES = Change.READ | Change.WRITTEN | Change.ATTRIBUTES | Change.CLOSED_WRITER | Change.CLOSED_READER | Change.OPENED

/**
 * Whoever hears of changes. It is told inside the change, so what it notes in shared memory is undone together with the
 * change, and there is never an event for something that did not happen. `Head.WATCHED` says of what it wants to hear.
 */
export interface Witness {
  /** Something happened to `ino`. `entry` is the name that it was reached by, or 0 when that is not known. `pair` joins the two halves of a move. */
  tell(change: Change, ino: number, entry: number, pair?: number): void
  /** The same for a file that was reached through an open one. */
  tellOpen(change: Change, ino: number, handle: number): void
  /** The last thing that is told of a file. Its number may be another one's afterwards. */
  tellGone(ino: number): void
  /** The change is over and the lock is open. Those who sleep can be woken. */
  spread(): void
}
