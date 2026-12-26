/** A page that can start no Worker any more: it would have other Web Locks than the page, or other tables. */
import type { KeptLock } from "../../store/disk/web-locks.ts"

/** No Worker that this page starts can work with it any more. */
export abstract class NeedsReload extends Error {}
/**
 * In Chromium, Workers that a page starts after the site's data was cleared have other Web Locks than the page. It
 * could not tell whether they live, and take the number and the memory of a running one.
 */
export class OtherLocks extends NeedsReload {
  constructor() {
    super("The site's data was cleared, so this page needs a reload before it can start anything.")
  }
}
/** A Worker's script has other tables than the page, as when the site has got new files since the page was loaded. */
export class OtherBuild extends NeedsReload {
  constructor(worker: string) {
    super(
      `The script of ${worker} is from another build than this page, so the page needs a reload before it can start anything.`,
    )
  }
}
/** A Worker did not find the page's lock. Throws, unless the page had lost it for a moment and has it again. */
export async function excuse(lock: KeptLock, changesBefore: number): Promise<void> {
  if (!(await lock.wasAway(changesBefore))) throw new OtherLocks()
  await lock.held
}
