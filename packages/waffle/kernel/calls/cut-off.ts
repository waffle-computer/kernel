/** What a call leaves behind when the program that made it is cut off in the middle. */
import { LEAVE } from "../abi/trap.ts"
import type { RustCore } from "../core.ts"
import { Waiter } from "../worker/task/unfinished.ts"
import type { WorkerCalls, WorkerKernel } from "../worker/task/binding.ts"

interface Called {
  readonly kernel: WorkerKernel
  readonly calls: WorkerCalls
  readonly core: RustCore | undefined
}

/**
 * Whatever cut a program off, such as a full stack, may have done so in the middle of a call. Then others wait for its lock,
 * and what it has noted here would count for the next call of somebody else.
 *
 * A Worker that was told to stop does nothing of that and nothing more, for its lock can be somebody else's already. It asks
 * by itself, because what comes out of a program doesn't say so: a call that hears of it ends the program with a trap.
 */
export function abandonCall({ kernel, calls, core }: Called): void {
  kernel.heed()
  if (!("fast" in calls)) return calls.core.abandon()
  calls.files.waiter = Waiter.NOBODY
  calls.halfOpen = 0
  core?.abandon()
  calls.kernel.abandon()
  calls.files.closeKept()
}
/** The same once a program has left. `error` is what ended it. Without one, or with `LEAVE`, it was in no call. */
export function cleanUpAfter(called: Called, error: unknown): void {
  if (error !== undefined && error !== LEAVE) abandonCall(called)
}
