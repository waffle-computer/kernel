import { WorkerStartError } from "../../../proc/start-diagnostic.ts"
import type { ProcessContext } from "../../../proc/types.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { ImageHost, RuntimeChild } from "../image-records.js"
import type { ThreadProcessEnd } from "../threads/launch.js"

/**
 * The worker that selected the outcome may still be draining its diagnostic. If the host
 * selected it or the claimant crashed, the last guest to end suffices. Wake native waits
 * without revoking any lane so parked observers can see the outcome in either case.
 */
export function canConfirmImageExit(child: RuntimeChild): boolean {
  const shared = child.sharedGuest
  if (child.acknowledged || shared?.ended) return true
  if (!shared?.threaded) return child.failed
  if (child.failed && !shared.threads.size) return true
  let ended = child.workerImage?.guestEnded === true
  if (!ended) shared.wakeSignalWait?.()
  for (const thread of shared.threads.values()) {
    if (!thread.posted || thread.workerImage.guestEnded) continue
    thread.wakeSignalWait?.()
    ended = false
  }
  return ended
}

/** A sibling's report only ends that guest. Preserve its cleanup diagnostics while waiting. */
export function deferCompletion(
  child: RuntimeChild,
  data: ThreadProcessEnd,
  host: ImageHost,
): boolean {
  const shared = child.sharedGuest
  if (!shared?.threaded) return false
  if (data.claimed) shared.ended = true
  if (data.type !== WorkerMessageType.ERROR && data.signal) return false
  if (canConfirmImageExit(child)) return false
  if (data.cleanupErrors?.length)
    host.report(new Error(`Worker cleanup: ${data.cleanupErrors.join("; ")}`))
  return true
}

/** Only a failure before main entered can be a process startup failure. */
export function reportImageExit(
  context: ProcessContext,
  data: ThreadProcessEnd,
  entered = true,
): void {
  if (data.type === WorkerMessageType.EXIT && data.signal) context.defaultSignal(data.signal)
  else if (data.type === WorkerMessageType.EXIT) context.exit(data.code)
  else if (data.type === WorkerMessageType.ERROR && !entered)
    context.startFailed(new WorkerStartError(data.message, data.errno, data.diagnostic))
  else context.fail(new Error(data.message))
}
