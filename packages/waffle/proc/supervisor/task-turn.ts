import { afterTask } from "../intrinsics/after-task.ts"
import type { WaitAsyncResult } from "../intrinsics/host.ts"

/** Yields to the event loop for one macrotask. */
export function yieldTask(): Promise<void> {
  return new Promise((resolve) => afterTask(resolve))
}

/**
 * Join an `Atomics.waitAsync` in a loop on the page, and always give the page a task turn. A wait
 * whose word already changed settles at once, so a loop that only awaits it runs on microtasks.
 * While another Worker keeps changing the word, the page would then get no timer and no message,
 * not even the one the loop waits for.
 */
export async function waitTaskTurn(wait: WaitAsyncResult): Promise<void> {
  if (!wait.async) return yieldTask()
  await wait.value
}
