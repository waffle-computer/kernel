/** The start of process number 1. */
import { Errno, G } from "../../tables/layout.ts"
import { type Kernel, startLocked } from "../../core.ts"

/**
 * Starts a program as process number 1 of its system, in one step: nobody finds it there under another number. Its page, group,
 * session and app have the number too. It is part of a change of the tables, and a start that is refused changes nothing.
 */
export function startFirst(kernel: Kernel, page: number, request: Uint8Array): number {
  if (kernel.words[G.First] !== 0) return -Errno.EXIST
  kernel.set(G.NextPid, 1)
  // The page has a number already, so the next ones have to be looked for.
  kernel.set(G.PidsAgain, 1)
  kernel.set(G.First, kernel.freeSlot(true) + 1)
  const pid = startLocked(kernel, page, request)
  if (pid < 0) kernel.undoAll()
  return pid
}
