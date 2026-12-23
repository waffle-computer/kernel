import { DiskHold, type FileState, Head } from "../../kernel/core.ts"

/**
 * A tab that is hidden has to let go of the volume's file, so that another one can have it. Its programs live on. For
 * whoever decides when: the disk Worker answers through `Head.FILE_STATE`, and wakes those who wait on that word.
 */

/** Save everything, close the file and give the volume's lock back. Programs that need the disk wait from then on. */
export const letGo = (w: Int32Array): void => tell(w, DiskHold.LET_GO)
/** Take the lock and open the file again. Goes on only if nobody else has written to the volume since. */
export const takeBack = (w: Int32Array): void => tell(w, DiskHold.KEEP)

function tell(w: Int32Array, hold: number): void {
  Atomics.store(w, Head.DISK_HOLD, hold)
  Atomics.notify(w, Head.DISK_HOLD)
  wake(w)
}
/** Something happened that can mean that the site's data was cleared. The disk Worker finds out at once. */
export function doubtFile(w: Int32Array): void {
  Atomics.add(w, Head.FILE_DOUBTS, 1)
  wake(w)
}
function wake(w: Int32Array): void {
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
}

export function setFileState(w: Int32Array, state: FileState): void {
  Atomics.store(w, Head.FILE_STATE, state)
  Atomics.notify(w, Head.FILE_STATE)
}
export const fileState = (w: Int32Array): FileState => Atomics.load(w, Head.FILE_STATE) as FileState
