import { reflectApply } from "../../proc/intrinsics/core.ts"
import { closePort, scheduleImmediate, scheduleTimeout } from "../../proc/intrinsics/host.ts"
import { describeWorkerError } from "./completion.js"
import type {
  RuntimeWorkerHost,
  RuntimeWorkerMessage,
  ThreadEntry,
  WorkerTerminalEvent,
} from "./contracts.js"
import type { captureWorkerHost } from "./host-hooks.js"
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
async function reportThreadEnded(
  launch: number,
  post: (message: RuntimeWorkerMessage) => void,
): Promise<void> {
  await new Promise<void>((resolve) => {
    if (scheduleImmediate) scheduleImmediate(resolve)
    else scheduleTimeout(resolve, 0)
  })
  post({ type: WorkerMessageType.THREAD_ENDED, launch })
}

/** Removes the listeners of the idle Worker, while it has them. */
let stopIdleWatch: (() => void) | undefined

/**
 * Until the next thread starts, whatever fails in this Worker belongs to no thread: tell the page,
 * which runs no other thread here. A browser tells the page nothing of an unhandled rejection.
 */
function watchIdleWorker(
  launch: number,
  host: RuntimeWorkerHost,
  { postToHost, addListener, removeListener }: ReturnType<typeof captureWorkerHost>,
): void {
  if (!addListener || !removeListener) return
  const failed = (event: WorkerTerminalEvent) => {
    event.preventDefault()
    const message = describeWorkerError(event.reason ?? event.error)
    postToHost({ type: WorkerMessageType.IDLE_FAILED, launch, message })
  }
  const events = ["error", "unhandledrejection"] as const
  for (const event of events) reflectApply(addListener, host, [event, failed])
  stopIdleWatch = () => {
    for (const event of events) reflectApply(removeListener, host, [event, failed])
  }
}

/** A start request arrived: its own thread answers for failures from here. */
export function endIdleWatch(): void {
  stopIdleWatch?.()
  stopIdleWatch = undefined
}

/** The thread of `launch` is over: its Worker is ready for the process's next one. */
export async function leaveWorkerIdle(
  launch: number,
  host: RuntimeWorkerHost,
  hooks: ReturnType<typeof captureWorkerHost>,
): Promise<void> {
  watchIdleWorker(launch, host, hooks)
  await reportThreadEnded(launch, hooks.postToHost)
}
