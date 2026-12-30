import { msAt } from "../time.ts"
import { DiskHold, FileState, Head, LossState } from "../../kernel/tables/store.ts"
import { Flag } from "./head-values.ts"

/**
 * A tab that is hidden has to let go of the volume's file, so that another one can have it. Its programs live on. For
 * whoever decides when: the disk Worker answers through `Head.FILE_STATE`, and wakes those who wait on that word.
 */

/** Save everything, close the file and give the volume's lock back. Programs that need the disk wait from then on. */
export const letGo = (w: Int32Array): void => tell(w, DiskHold.LET_GO)
/**
 * The same for a page that ends and has time: a disk that refuses the last save is asked again, and until it takes that, the file stays
 * open. `letGo` ends this. A file that was given up already goes as before.
 */
export function letGoOnceSaved(w: Int32Array): void {
  const before = Atomics.compareExchange(w, Head.DISK_HOLD, DiskHold.KEEP, DiskHold.ONCE_SAVED)
  if (before !== DiskHold.KEEP) return letGo(w)
  Atomics.notify(w, Head.DISK_HOLD)
  wake(w)
}
/** Take the lock and open the file again. Goes on only if nobody else has written to the volume since. */
export const takeBack = (w: Int32Array): void => tell(w, DiskHold.KEEP)

function tell(w: Int32Array, hold: number): void {
  Atomics.store(w, Head.DISK_HOLD, hold)
  Atomics.notify(w, Head.DISK_HOLD)
  wake(w)
}
/** The file may have been deleted, and nothing says so. The disk Worker finds out at once, and answers no sync before that. */
export function doubtFile(w: Int32Array): void {
  Atomics.add(w, Head.FILE_DOUBTS, 1)
  wake(w)
}
/** Somebody looks at the page. From now on the disk Worker makes the flushes ahead that the first save needs. */
export function tellSeen(w: Int32Array): void {
  if (Atomics.exchange(w, Head.SEEN, Flag.UP) === Flag.DOWN) wake(w)
}
/** Nobody can see the page, or somebody can again. A program that runs on in a hidden one is served as before. */
export function tellHidden(w: Int32Array, isHidden: boolean): void {
  const flag = isHidden ? Flag.UP : Flag.DOWN
  // What was left undone is due once somebody looks.
  if (Atomics.exchange(w, Head.PAGE_HIDDEN, flag) !== flag) wake(w)
}
/**
 * The browser is about to stop the page and its Workers wherever they are, or lets them go on. In between the disk Worker writes nothing,
 * also when it does go on: its page may have ended, and somebody else may have the volume.
 */
export function tellStopped(w: Int32Array, isStopped: boolean): void {
  Atomics.store(w, Head.PAGE_STOPPED, isStopped ? Flag.UP : Flag.DOWN)
  if (!isStopped) wake(w)
}
export const isStopped = (w: Int32Array): boolean =>
  Atomics.load(w, Head.PAGE_STOPPED) !== Flag.DOWN
export const isHidden = (w: Int32Array): boolean => Atomics.load(w, Head.PAGE_HIDDEN) !== Flag.DOWN
/** Since when changes that were saved are missing, in ms since 1970, or undefined when none are. 0 when nothing is left. See `Loss`. */
export function lostSince(w: Int32Array): number | undefined {
  if (Atomics.load(w, Head.LOSS) === LossState.NONE) return undefined
  return msAt(w, Head.LOSS_SINCE)
}
/** A person knows about that, and what was saved after the gap may go away. */
export function forgetLoss(w: Int32Array): void {
  Atomics.compareExchange(w, Head.LOSS, LossState.FOUND, LossState.SEEN)
  wake(w)
}
function wake(w: Int32Array): void {
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
}

/** In `Head.DISK_GONE`: the disk Worker lives. */
const HERE = 0
export const isDiskGone = (w: Int32Array): boolean => Atomics.load(w, Head.DISK_GONE) !== HERE

/**
 * After `CLEARED` it stays as it is. The page says that too, and ends the disk Worker. Chromium lets an ended Worker go on for up to two
 * seconds, and one that was only slow would say next how its last save went.
 */
export function setFileState(w: Int32Array, state: FileState): void {
  let before = fileState(w)
  while (before !== FileState.CLEARED) {
    const found = Atomics.compareExchange(w, Head.FILE_STATE, before, state)
    if (found === before) break
    before = found
  }
  Atomics.notify(w, Head.FILE_STATE)
}
export const fileState = (w: Int32Array): FileState => Atomics.load(w, Head.FILE_STATE) as FileState
export const isLetGo = (w: Int32Array): boolean => Atomics.load(w, Head.DISK_HOLD) !== DiskHold.KEEP
export type Heard = DiskHold.HEARD | DiskHold.ONCE_SAVED
/** Which request this save covers, or nothing if the page has taken the volume back. */
export function hearLetGo(w: Int32Array): Heard | undefined {
  const request = Atomics.compareExchange(w, Head.DISK_HOLD, DiskHold.LET_GO, DiskHold.HEARD)
  if (request === DiskHold.KEEP) return undefined
  return request === DiskHold.ONCE_SAVED ? DiskHold.ONCE_SAVED : DiskHold.HEARD
}
/** The page ends, and gives the disk time to take the last save. */
export const isOnceSaved = (w: Int32Array): boolean =>
  Atomics.load(w, Head.DISK_HOLD) === DiskHold.ONCE_SAVED
/** A page that lets go again writes LET_GO. Only the disk Worker can write HEARD. */
export const isHeard = (w: Int32Array, heard: Heard): boolean =>
  Atomics.load(w, Head.DISK_HOLD) === heard
/** Its last save is done, and nobody can use the file. It may be on its way back. */
export const isClosed = (w: Int32Array): boolean => closed(fileState(w))
const closed = (state: FileState): boolean => isOut(state) || state === FileState.RETURNING
const isOut = (state: FileState): boolean =>
  state === FileState.CLOSED || state === FileState.LEAVING
/** The Worker announces the close only after its last save. */
export const hadLastSave = (state: FileState): boolean =>
  closed(state) || state === FileState.CLOSING
/** The page has given its file to others, and hasn't asked for it back. */
export const isAway = (w: Int32Array): boolean => isOut(fileState(w)) && isLetGo(w)
/** The lock is free for others too, and the disk Worker asks for it only when the page wants the file back. */
export const isVolumeFree = (w: Int32Array): boolean =>
  fileState(w) === FileState.CLOSED && isLetGo(w)
/** A close can finish as we look. Both sides of that transition mean the file is still on its way back. */
export const isComingBack = (w: Int32Array, state = fileState(w)): boolean =>
  hadLastSave(state) && !isLetGo(w)
