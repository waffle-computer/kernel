/** The start of process number 1. */
import { Errno, G, startFor, type Kernel } from "../../core.ts"

/** The first number after it. */
const NEXT_PID = 2

/**
 * Starts a program as process number 1 of its system, in one step: nobody finds it there under another number. Its page, group,
 * session and app have the number too. It is part of a change of the tables, and ends that.
 */
export function startFirst(kernel: Kernel, page: number, request: Uint8Array): number {
  if (kernel.words[G.First] !== 0) return -Errno.EXIST
  kernel.set(G.NextPid, 1)
  // The page has a number already, so the next ones have to be looked for.
  kernel.set(G.PidsAgain, 1)
  kernel.set(G.First, kernel.freeSlot(true) + 1)
  // The start is a change of its own, which would take these back.
  kernel.savepoint()
  return startFor(kernel, page, request)
}
/** After a start that was refused, in a change of its own. Rust has taken everything back by itself then. */
export function forgetFirst(kernel: Kernel): void {
  if (kernel.words[G.First] === 0) return
  kernel.set(G.First, 0)
  kernel.set(G.NextPid, NEXT_PID)
}
