/** What a call of the page does when it finds that the page itself has the lock. */
import { KernelError } from "../../tables/kernel-error.ts"
import { Errno } from "../../tables/layout.ts"
import { LockTaken } from "../../tables/lock.ts"
import type { HostCalls } from "../host-calls.ts"
import type { TableOwner } from "./table-owner.ts"

/** The lock and the call that can undo an interrupted change without taking that lock again. */
export interface PageChange {
  readonly kernel: TableOwner
  readonly forNotes: Pick<HostCalls, "abandon"> | undefined
}

/**
 * Gives back a lock that the page has left over from a change that was cut short, and its undo too. A live change of the page ends before
 * the next microtask, so only such a one still has the lock then.
 */
export function freeIfLeft({ kernel, forNotes }: PageChange): void {
  const { mutex, broken } = kernel
  if (!mutex.held()) return
  queueMicrotask(() => {
    // With broken tables nobody needs the lock any more.
    if (mutex.held() && !broken.found()) forNotes?.abandon()
  })
}
/** Throws `LockTaken` when the page has the lock itself. The next try finds it free, see `freeIfLeft`. */
export function retryIfHeld(page: PageChange, what: string): void {
  if (!page.kernel.mutex.held()) return
  if (!page.forNotes) throw new KernelError(Errno.NOMEM, `no instance to ${what}`)
  freeIfLeft(page)
  throw new LockTaken(`the page has the lock already, so it can't ${what}`)
}
