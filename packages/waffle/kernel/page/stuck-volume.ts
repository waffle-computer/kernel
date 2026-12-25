/**
 * What a page does when its disk Worker doesn't give the volume back by itself. The browser takes the Worker's Web Locks away when it
 * has ended it, and that can take a while: Chromium lets a Worker that is busy with its disk go on for two seconds. It can also never
 * come. Chromium before 161 doesn't finish closing a file when a page from before a clear of the site's data still makes one: it then
 * deletes what others have written since the clear. Such a Worker keeps its Web Locks for as long as its page is there.
 */
import { isVolumeThere } from "../../store/disk/disk-file.ts"
import { freeVolume, lifeLock, mayHaveVolume } from "../../store/disk/disk-watch.ts"
import { whenReleased } from "../../store/disk/web-locks.ts"
import type { DiskSetup } from "./disk-messages.ts"

export interface StuckVolume {
  /** Whether the site still has the file. */
  isThere(): Promise<boolean>
  /** Whether its Worker has the volume, or can still get it. So it is too when the browser doesn't say. */
  isHeld(): Promise<boolean>
  /** Lets others have the volume, once its Worker was told to end. Never rejects, and takes two seconds at most. */
  free(): Promise<void>
}
export const stuckVolume = (
  { name, life }: Pick<DiskSetup, "name" | "life">,
  locks: Pick<LockManager, "query" | "request"> = navigator.locks,
): StuckVolume => ({
  isThere: () => isVolumeThere(name),
  isHeld: () => answerOr(mayHaveVolume(name, life, locks), true),
  async free() {
    const late = new AbortController()
    await answerOr(whenReleased(locks, lifeLock(life), late.signal), undefined)
    late.abort()
    // One that is still there has the only open file, so whoever gets the lock now waits for that file.
    await answerOr(freeVolume(name, life, locks), undefined)
  },
})

/** Files that are only in the Worker's memory. Nobody else waits for them. */
export const NEVER_STUCK: StuckVolume = {
  isThere: () => Promise.resolve(true),
  isHeld: () => Promise.resolve(false),
  free: () => Promise.resolve(),
}

/** No end waits longer for a browser that says nothing. */
const ANSWER_MS = 1000
/** What the browser answers, or `instead` when it fails or says nothing. */
export async function answerOr<T>(asking: Promise<T>, instead: T): Promise<T> {
  const late = Promise.withResolvers<T>()
  const timer = setTimeout(() => late.resolve(instead), ANSWER_MS)
  try {
    return await Promise.race([asking, late.promise])
  } catch {
    return instead
  } finally {
    clearTimeout(timer)
  }
}
