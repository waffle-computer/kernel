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

/** A live page change ends before the next microtask. If it still owns the lock then, its undo was cut short too. */
export function retryIfHeld(page: PageChange, what: string): void {
  const { mutex } = page.kernel
  if (!mutex.held()) return
  const rust = page.forNotes
  if (!rust) throw new KernelError(Errno.NOMEM, `no instance to ${what}`)
  queueMicrotask(() => {
    // With broken tables nobody needs the lock any more.
    if (mutex.held() && !page.kernel.broken.found()) rust.abandon()
  })
  throw new LockTaken(what)
}
