import { isValidProgramBufferMeta } from "../../../memory/program-buffers.js"
import { isCollectedProcess, settlePendingDirectoryDiagnostic } from "../../../proc/directory.js"
import { MAIN_THREAD_ID } from "../../../proc/directory/arbiter.js"
import { readOutcome, startStatus } from "../../../proc/outcome.js"
import { ProcOperation } from "../../../proc/owner/proc-operation.js"
import { WORKER_PROCESS_MESSAGE } from "../../../proc/owner/worker-transport.js"
import { ImagePhase, type ProcessTable } from "../../../proc/table.js"
import { ProcessErrno, ProcessError, type ProcessExit } from "../../../proc/types.js"
import { workerProcessDirectoryId, type WorkerProcessMessage } from "../../../proc/worker-client.js"
import { isVfsIdentityRevoked as isRevoked } from "../../../vfs/runtime-bridge.js"
import type { RuntimeWorkerMessage, RuntimeWorkerRequest } from "../../worker.js"
import { WorkerMessageType } from "../../worker/message-types.js"
import type { ProcessFilesystem, WorkerLaunchOptions } from "../contracts.js"
import { isCompanionTransferMessage } from "../continuation/companion-transfer.js"
import type { ImageHost, RuntimeChild } from "../image-records.js"
import type { PipeReturns } from "../pipes/returns.js"
import {
  canConfirmImageExit,
  confirmClaimantCrash,
  deferCompletion,
  replacedCleanupFailed,
  reportImageExit,
} from "../retirement/image-completion.js"
import { senderRevoked, type SenderAdmission } from "../sender-admission.js"
import type { TerminalOutputs } from "../terminal-outputs.js"
import { recordMainControlBytes } from "./in-place-stop.js"

/** Host capabilities required to dispatch main Worker image messages and errors. */
export interface MainChildMessageHost {
  readonly table: ProcessTable
  readonly filesystem: ProcessFilesystem
  readonly admission: SenderAdmission
  readonly pipeReturns: PipeReturns
  readonly terminalOutputs: TerminalOutputs
  readonly host: ImageHost
  currentChild(child: RuntimeChild): boolean
  disposeNotifications(child: RuntimeChild): void
  disposeNetwork(child: RuntimeChild): void
  stopSafely(child: RuntimeChild): void
}

export function handleControlAllocation<T extends RuntimeWorkerRequest>(
  deps: Pick<MainChildMessageHost, "pipeReturns">,
  child: import("./main-launch.js").MainImage,
  options: WorkerLaunchOptions<T>,
  data: Extract<
    RuntimeWorkerMessage,
    { readonly type: typeof WorkerMessageType.SHARED_CONTROL_ALLOCATION }
  >,
): void {
  recordMainControlBytes(child, data.buffer)
  if (options.graphics) return
  child.workerImage?.controlAllocated(data.buffer, data.meta)
  if (!isValidProgramBufferMeta(data.buffer, data.meta)) return
  deps.pipeReturns.allocationCreated(
    data.meta.allocationId,
    child.physicalWorker,
    child.identity.rootPid,
  )
}

function handleImmediateChildMessage<T extends RuntimeWorkerRequest>(
  deps: MainChildMessageHost,
  child: RuntimeChild,
  options: WorkerLaunchOptions<T>,
  data: RuntimeWorkerMessage,
): boolean {
  if (data.type === WorkerMessageType.CAPTURE) {
    if (child.continuation && child.ownerImage) {
      deps.host.captured?.(child.ownerImage, data.snapshot)
    }
    return true
  }
  if (isCompanionTransferMessage(data)) {
    child.companionResponder?.receive(data)
    return true
  }
  if (data.type === WorkerMessageType.SHARED_CONTROL_ALLOCATION) {
    handleControlAllocation(deps, child, options, data)
    return true
  }
  if (data.type === WorkerMessageType.OBSERVATION_ERROR) {
    const error = new Error(data.message)
    child.idleFailure ??= { error }
    child.execUnwind?.fail(error)
    deps.host.report(error)
    return true
  }
  if (data.type === WorkerMessageType.TERMINAL_OUTPUT) {
    // Bytes the guest was told it wrote are delivered even after a signal won.
    deps.terminalOutputs.service(child.identity.rootPid)
    return true
  }
  if (data.type === WorkerMessageType.EXEC_UNWOUND) {
    child.execUnwind?.acknowledge(data.generation)
    return true
  }
  if (data.type === WorkerMessageType.IDLE_FAILED) {
    const error = new ProcessError(ProcessErrno.IO, `idle exec Worker failed: ${data.message}`)
    child.idleFailure ??= { error }
    child.execUnwind?.fail(error)
    return true
  }
  return false
}

function executableMessage(
  message: WorkerProcessMessage,
  name?: (executable: string) => string,
): WorkerProcessMessage {
  if (!name) return message
  if (message.operation === ProcOperation.EXEC) {
    return {
      ...message,
      request: { ...message.request, executable: name(message.request.executable) },
    }
  }
  return message
}

/** Routes a `runtime-proc` message posted by either the main image or a secondary thread image. */
export function handleChildProcessMessage(
  deps: Pick<MainChildMessageHost, "host">,
  child: RuntimeChild,
  data: WorkerProcessMessage,
  options: WorkerLaunchOptions,
  selected: ProcessExit | null,
  filesystemRevoked: boolean,
  key: number | undefined,
): void {
  if (workerProcessDirectoryId(data.transport) !== workerProcessDirectoryId(child.transport)) {
    return
  }
  if (senderRevoked(selected, filesystemRevoked)) {
    deps.host.rejectRuntimeMessage(data, child.context.pid)
    return
  }
  const message = executableMessage(data, options.executableName)
  void deps.host
    .runtimeMessage(
      message,
      child.context.pid,
      key === undefined ? undefined : { key, generation: child.generation },
    )
    .catch((error) => deps.host.report(error))
}

function finishWorkerMessage(
  deps: MainChildMessageHost,
  child: RuntimeChild,
  data: Extract<
    RuntimeWorkerMessage,
    { type: typeof WorkerMessageType.EXIT | typeof WorkerMessageType.ERROR }
  >,
  entered: boolean,
): void {
  const { context, filesystem } = child
  // Another image of a threaded process may still be inside a lane section: the process's stop
  // fences the lanes before anything is reaped.
  const alone = !child.sharedGuest?.threads.size
  child.acknowledged = alone
  // The terminal claim comes first; resources retire after it.
  reportImageExit(context, data, entered)
  if (!entered && data.type === WorkerMessageType.ERROR) {
    settlePendingDirectoryDiagnostic(child.transport)
  }
  deps.disposeNotifications(child)
  deps.disposeNetwork(child)
  if (alone) child.reaped = deps.filesystem.reap(filesystem)
  if (child.reaped) void child.reaped.catch(() => {})
  if (data.cleanupErrors?.length) {
    deps.host.report(new Error(`Worker cleanup: ${data.cleanupErrors.join("; ")}`))
  }
}

function handleCleanupError(
  deps: MainChildMessageHost,
  child: RuntimeChild,
  data: Extract<RuntimeWorkerMessage, { type: typeof WorkerMessageType.CLEANUP_ERROR }>,
): void {
  const { context } = child
  const cleanupError = new Error(`Worker replacement cleanup: ${data.message}`)
  child.idleFailure ??= { error: cleanupError }
  child.execUnwind?.fail(cleanupError)
  if (deps.table.get(context.pid)?.image.phase === ImagePhase.RETIRING) {
    child.failed = true
    context.fail(cleanupError)
    return
  }
  if (replacedCleanupFailed(context, data)) return
  if (deferCompletion(child, data, deps.host)) return
  child.failed = true
  if (data.cleanupErrors.length) {
    deps.host.report(new Error(`${data.message}: ${data.cleanupErrors.join("; ")}`))
  }
  if (data.signal) context.defaultSignal(data.signal)
  else context.exit(data.code)
  deps.stopSafely(child)
}

/** Dispatches one message received from a live main Worker image. */
export function handleMainChildMessage<T extends RuntimeWorkerRequest>(
  deps: MainChildMessageHost,
  child: RuntimeChild,
  options: WorkerLaunchOptions<T>,
  data: RuntimeWorkerMessage,
): void {
  const { context, filesystem } = child
  if (!deps.currentChild(child)) {
    deps.admission.traceProcess(child.identity, "dropped", "stale-image")
    return
  }
  if (handleImmediateChildMessage(deps, child, options, data)) return
  const filesystemRevoked = data.type === WORKER_PROCESS_MESSAGE && isRevoked(filesystem)
  let selected: ReturnType<typeof readOutcome>
  let entered = false
  try {
    selected = readOutcome(context.outcome)
    if (data.type === WorkerMessageType.ERROR) entered = startStatus(context.outcome) === 0
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    if (data.type !== WORKER_PROCESS_MESSAGE) return
    selected = null
  }
  if (data.type === WORKER_PROCESS_MESSAGE) {
    handleChildProcessMessage(
      deps,
      child,
      data,
      options,
      selected,
      filesystemRevoked,
      child.ownerImage,
    )
    return
  }
  if (data.type === WorkerMessageType.CLEANUP_ERROR) {
    handleCleanupError(deps, child, data)
    return
  }
  if (data.type !== WorkerMessageType.EXIT && data.type !== WorkerMessageType.ERROR) {
    options.onMessage?.(data, context)
    return
  }
  child.execUnwind?.fail(new Error("Worker ended during in-place exec unwind"))
  if (!deferCompletion(child, data, deps.host)) finishWorkerMessage(deps, child, data, entered)
}

/** Handles an uncaught Worker `ErrorEvent` for a live main Worker image. */
export function handleMainChildError(
  deps: MainChildMessageHost,
  child: RuntimeChild,
  event: ErrorEvent,
): void {
  const { context } = child
  event.preventDefault()
  if (!deps.currentChild(child)) {
    deps.admission.traceProcess(child.identity, "dropped", "stale-image")
    return
  }
  child.failed = true
  child.execUnwind?.fail(
    event.error ?? new Error(event.message || "Worker failed during in-place exec unwind"),
  )
  confirmClaimantCrash(child, MAIN_THREAD_ID)
  let status: number
  try {
    status = startStatus(context.outcome)
  } catch (error) {
    // Browser error delivery may outlive collection; it cannot target a recycled row.
    if (
      error instanceof ProcessError &&
      (error.errno === ProcessErrno.SRCH || error.errno === ProcessErrno.CHILD)
    ) {
      deps.disposeNetwork(child)
      return
    }
    throw error
  }
  // The terminal claim comes first; the network and an unstarted bootstrap retire after it.
  if (status !== 0) {
    context.startFailed(event.error ?? new Error(event.message))
    settlePendingDirectoryDiagnostic(child.transport)
  } else {
    context.fail(new Error(event.message), child.threadPark?.permitted ? MAIN_THREAD_ID : undefined)
  }
  if (canConfirmImageExit(child)) deps.disposeNetwork(child)
}
