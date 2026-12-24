/**
 * What a page does when its disk Worker has done the last save, and then never comes back from closing the file. Chromium
 * before 161 does that when a page from before a clear of the site's data still makes a file: it then deletes what others have
 * written since the clear. Such a Worker can't be ended, and keeps its Web Locks for as long as its page is there.
 */
import { isVolumeThere } from "../../store/disk/disk-file.ts"
import { freeVolume } from "../../store/disk/disk-watch.ts"
import type { DiskSetup } from "./disk-messages.ts"

export interface StuckVolume {
  /** Whether the site still has the file. */
  isThere(): Promise<boolean>
  /** Lets others have the volume. Only once its Worker was told to end. */
  free(): Promise<void>
}
export const stuckVolume = ({ name, life }: DiskSetup): StuckVolume => ({
  isThere: () => isVolumeThere(name),
  free: () => freeVolume(name, life),
})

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
