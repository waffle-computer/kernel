/** How a page that is left gets its disk Worker to save the volume and give its file up. */
import { fileState, letGo } from "../../store/disk/disk-hold.ts"
import { FileState } from "../tables/store.ts"

/** A page must not hold up the next one when the disk is slow. What is lost then is what a crash would lose. */
const LAST_SAVE_MS = 250
/** The disk Worker closes the file between two writes. After one that takes longer it finds out by itself. */
const CLOSE_MS = 50

/**
 * The disk Worker sleeps where no message reaches it. Chromium ends such a Worker only two seconds after its page is left,
 * and until then the next page waits for the volume. Firefox and WebKit end it at once, before it has saved. So the page
 * wakes it and stays until everything is saved. It does not wait until the file is closed: in WebKit that needs the page.
 *
 * It does not ask for a sync. That would write this page's mark, and the programs of a page that comes back would end although
 * this one only looked.
 *
 * `begun` is called as soon as the Worker has been told. The browser can end the page at any moment from then on.
 */
export function leaveVolume(w: Int32Array, begun: () => void, limitMs = LAST_SAVE_MS): void {
  letGo(w)
  const limit = performance.now() + limitMs
  begun()
  // A page's own thread may not wait in any other way.
  while (mayKeepVolume(w) && performance.now() < limit);
}
/**
 * The same page is about to be stopped, and its disk Worker with it. If the last save still isn't done, that Worker gives the rest of it
 * up: the volume stays as it was before that save, and a page that comes back saves the changes then.
 *
 * Here the page waits until the lock is free. One that is stopped with it keeps it, and a tab that is in line hears nothing. Only Chromium
 * says that it is about to stop a page, and its Workers need no page to close a file. False when the lock isn't free in time: nothing ends
 * one long write.
 */
export function waitForStop(w: Int32Array, limitMs = CLOSE_MS): boolean {
  const limit = performance.now() + limitMs
  const isFree = (): boolean => !HAS_LOCK.has(fileState(w))
  while (!isFree() && performance.now() < limit);
  return isFree()
}
/** The disk Worker has the volume's lock, or may still get it. */
const HAS_LOCK: ReadonlySet<FileState> = new Set([
  FileState.OPEN,
  FileState.CLOSING,
  FileState.RETURNING,
  FileState.LEAVING,
])
/** The disk Worker has not saved yet, or is still in line for the volume. A browser that stops it then may give it the lock later. */
const mayKeepVolume = (w: Int32Array): boolean =>
  fileState(w) === FileState.OPEN || fileState(w) === FileState.RETURNING
