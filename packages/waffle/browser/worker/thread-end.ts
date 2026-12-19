import { scheduleImmediate, scheduleTimeout } from "../../proc/intrinsics/host.ts"
import type { RuntimeWorkerMessage, ThreadEntry } from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

// What a secondary thread's bootstrap does after the thread returned, so that its Worker can
// prove to the page that nothing of the thread is left running.

/**
 * Join what the bootstrap started for a thread and did not wait for: everything it counted on its
 * attachment port is posted then. The port stays open here, because Firefox drops a message that
 * carries shared memory if its sender closes the port before the page has read it. The page closes
 * the channel once every counted message has arrived.
 */
export async function settleThread(
  { threadEntry }: { readonly threadEntry?: ThreadEntry },
  background: readonly (Promise<unknown> | undefined)[],
): Promise<void> {
  if (threadEntry) await Promise.allSettled(background)
}

/**
 * Tell the page the thread ended, from a new task, so a rejection that is already pending is
 * reported first. Node and Bun report it before their next task. Browsers queue the report only
 * after this task, behind any port message, so only a timer is sure to come later.
 */
export async function reportThreadEnded(
  launch: number,
  post: (message: RuntimeWorkerMessage) => void,
): Promise<void> {
  await new Promise<void>((resolve) => {
    if (scheduleImmediate) scheduleImmediate(resolve)
    else scheduleTimeout(resolve, 0)
  })
  post({ type: WorkerMessageType.THREAD_ENDED, launch })
}
