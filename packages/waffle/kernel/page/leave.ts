/** How a page that is left gets its disk Worker to save the volume and give its file up. */
import { letGo } from "../../store/disk/disk-hold.ts"
import { Head } from "../core.ts"

/** A page must not hold up the next one when the disk is slow. What is lost then is what a crash would lose. */
const LIMIT_MS = 250

/**
 * The disk Worker sleeps where no message reaches it. Chromium ends such a Worker only two seconds after its page is left,
 * and until then the next page waits for the volume. Firefox and WebKit end it at once, before it has saved. So the page
 * wakes it and stays until everything is saved. It does not wait until the file is closed: in WebKit that needs the page.
 */
export function leaveVolume(w: Int32Array): void {
  const want = Atomics.add(w, Head.SYNC_WANT, 1) + 1
  letGo(w)
  const limit = performance.now() + LIMIT_MS
  // A page's own thread may not wait in any other way.
  while (Atomics.load(w, Head.SYNC_DONE) - want < 0 && performance.now() < limit);
}
