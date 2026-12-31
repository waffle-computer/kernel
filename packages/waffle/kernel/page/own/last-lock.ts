/**
 * How long the end of a system waits for the kernel's lock, which it needs for its last save. A Worker can stand still with that lock, and
 * then only the browser's word that it is gone lets the page take the lock back, see `Undertaker`.
 */
import type { PageOwner } from "../../core/page-in-rust.ts"

/** Whoever has the lock for longer at the end doesn't give it back by itself. */
export const LAST_LOCK_MS = 1000
/** Chromium lets a script that computes go on for two seconds after `terminate`. Its thread and the page's own timers may need some more. */
const LAST_EXIT_MS = 4000

/**
 * Marks all Workers, so that none of them changes anything any more. False when somebody has kept the lock for so long. Throws when a
 * table is broken.
 */
export async function dismissAll(kernel: PageOwner, limitMs = LAST_LOCK_MS): Promise<boolean> {
  return (await kernel.whenFree(() => (kernel.dismissAll(), true), limitMs)) ?? false
}
/**
 * The same once all of them were told to end. An app that gives its disk less time doesn't wait longer in either wait.
 *
 * A page can stand still for the whole first wait. Its own overdue timer may then run before the browser's word gets here. In Chromium
 * the stuck Worker even computes on until the page goes on, because the task that ends it by force is one of the page's own thread. So the
 * page waits once more, with a clock that begins now. The disk Worker lives on, and may have the lock for a moment too.
 */
export async function dismissLate(kernel: PageOwner, saveLimitMs: number): Promise<boolean> {
  if (await dismissAll(kernel, Math.min(saveLimitMs, LAST_EXIT_MS))) return true
  return dismissAll(kernel, Math.min(saveLimitMs, LAST_LOCK_MS))
}
