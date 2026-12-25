/** A page whose Workers have other Web Locks than itself. */
import type { KeptLock } from "../../store/disk/web-locks.ts"

/**
 * In Chromium, Workers that a page starts after the site's data was cleared have other Web Locks than the page. It
 * could not tell whether they live, and take the number and the memory of a running one.
 */
export class NeedsReload extends Error {
  constructor() {
    super("The site's data was cleared, so this page needs a reload before it can start anything.")
  }
}
/** A Worker did not find the page's lock. Throws, unless the page had lost it for a moment and has it again. */
export async function excuse(lock: KeptLock, changesBefore: number): Promise<void> {
  if (!(await lock.wasAway(changesBefore))) throw new NeedsReload()
  await lock.held
}
