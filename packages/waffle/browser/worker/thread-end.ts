import { closePort, scheduleImmediate, scheduleTimeout } from "../../proc/intrinsics/host.ts"
import type { RuntimeWorkerMessage, ThreadEntry } from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

// What a secondary thread's bootstrap does after the thread returned, so that its Worker can
// prove to the page that nothing of the thread is left running.

/** What of a Worker's request says whether it runs a thread, and names the thread's last port. */
export interface ThreadSettleRequest {
  readonly threadEntry?: ThreadEntry
  readonly processOwner?: { readonly attachments?: MessagePort }
}

/**
 * Join what the bootstrap started and did not wait for, then close the attachment port. It is the
 * thread's last port: everything counted on it was posted by now.
 */
export async function settleThread(
  request: ThreadSettleRequest,
  background: readonly (Promise<unknown> | undefined)[],
): Promise<void> {
  if (!request.threadEntry) return
  await Promise.allSettled(background)
  const attachments = request.processOwner?.attachments
  if (attachments) closePort(attachments)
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
