// How a process image ends: the controls captured for it at construction, the claim of its terminal
// outcome, and the bookkeeping that follows. The captured controls outlive the process's row, so an
// exit that races the parent's reap still reports the outcome that won.

import { NodeKinds } from "../../core/node-kinds.js"
import { controlLoad } from "../control.js"
import { isCollectedProcess, settleDirectoryJobLifetimes } from "../directory.js"
import {
  isInstance,
  objectFreeze,
  objectHasOwn,
  reflectApply,
  rethrowStackExhaustion,
} from "../intrinsics.ts"
import {
  captureProcessObserver,
  type ProcessObservation,
  type ProcessObservationTransfer,
} from "../observation.js"
import { claimOutcome, OutcomeCell, readOutcome } from "../outcome.js"
import { hasLiveDirectoryLeader, terminateDirectorySiblings } from "../owner/directory-siblings.js"
import { ProcOperation } from "../owner/proc-operation.js"
import {
  wakeWorkerProcess,
  WORKER_PROCESS_MESSAGE,
  type WorkerExitRequest,
  type WorkerProcessClientOptions,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
  type workerProcessState,
} from "../owner/worker-transport.js"
import { defaultSignalTerminates, type SignalTransport } from "../signals.js"
import {
  checkedSignal,
  ExitCompletionError,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  ProcessExitKind,
  type ProcessKind,
} from "../types.js"

export interface CompletionContext {
  readonly pid: number
  readonly logicalPid: number
  readonly processKind: ProcessKind
  readonly outcome: SignalTransport["outcome"]
  readonly requestedSignal: SignalTransport["requestedSignal"]
  readonly transport: WorkerProcessTransport
  readonly source: WorkerProcessTransport
  readonly observation: ProcessObservationTransfer
  readonly notify: (message: WorkerProcessMessage) => void
  readonly revokeProcess?: (pid: number, transport: WorkerProcessTransport) => void
}

export function buildCompletionContext(
  options: WorkerProcessClientOptions,
  state: ReturnType<typeof workerProcessState>,
): CompletionContext {
  const live = options.transport
  const transport: WorkerProcessTransport = objectFreeze({
    kind: NodeKinds.DIRECTORY,
    bootstrapClaim: objectHasOwn(live, "bootstrapClaim") ? live.bootstrapClaim : undefined,
    generation: live.generation,
    directory: live.directory,
    lifetime: live.lifetime,
    identity: live.identity,
    slot: live.slot,
    pid: live.pid,
    bindings: [],
    resources: [],
    cwd: live.cwd,
  })
  const post = options.postMessage
  const revoke = options.revokeProcess
  return objectFreeze({
    pid: state.pid,
    logicalPid: state.processIdentity.pid,
    processKind: state.processKind,
    outcome: state.signals.outcome,
    requestedSignal: state.signals.requestedSignal,
    transport,
    source: live,
    observation: objectFreeze({
      kind: NodeKinds.DIRECTORY,
      directory: live.directory,
      slot: live.slot,
      pid: live.pid,
      lifetime: live.lifetime,
    }),
    notify: (message: WorkerProcessMessage) => reflectApply(post, options, [message]),
    revokeProcess: revoke
      ? (pid: number, target: WorkerProcessTransport) =>
          reflectApply(revoke, options, [pid, target])
      : undefined,
  })
}

export function checkedExitRequest(request: WorkerExitRequest): Pick<ProcessExit, "kind" | "code"> {
  const { kind, code } = request
  if (kind === ProcessExitKind.SIGNALED) return { kind, code: checkedSignal(code) }
  if (kind !== ProcessExitKind.EXITED || !Number.isSafeInteger(code))
    throw new ProcessError(ProcessErrno.INVAL, "invalid exit request")
  return { kind, code }
}

function revokeProcessTargets(
  revokeProcess: (pid: number, transport: WorkerProcessTransport) => void,
  pid: number,
  siblings: readonly number[],
  source: WorkerProcessTransport,
): { readonly error: unknown } | undefined {
  let first: { readonly error: unknown } | undefined
  try {
    revokeProcess(pid, source)
  } catch (error) {
    rethrowStackExhaustion(error)
    first = { error }
  }
  for (let index = 0; index < siblings.length; index++) {
    try {
      revokeProcess(siblings[index]!, source)
    } catch (error) {
      rethrowStackExhaustion(error)
      first ??= { error }
    }
  }
  return first
}

/** Null when the signal's default action leaves an unsettled, unkilled process running. */
export function defaultSignalWinner(
  completion: CompletionContext,
  signal: number,
): ProcessExit | null {
  const { outcome, requestedSignal, transport, logicalPid, pid, processKind } = completion
  const settled = readOutcome(outcome)
  const killed = controlLoad(requestedSignal, 0) === 9
  if (!settled && !killed && !defaultSignalTerminates(signal)) return null
  const localSignal =
    processKind === "thread" && hasLiveDirectoryLeader(transport.directory, logicalPid, pid)
  return claimOutcome(
    outcome,
    {
      kind: ProcessExitKind.SIGNALED,
      code: controlLoad(requestedSignal, 0) === 9 ? 9 : signal,
    },
    undefined,
    undefined,
    localSignal,
  )
}

/** Claim the exit status or terminating signal `result`, or return the outcome already claimed. */
export function exitWinner(
  completion: CompletionContext,
  result: Pick<ProcessExit, "kind" | "code">,
): ProcessExit | null {
  const { outcome, transport, logicalPid, pid, processKind } = completion
  const localSignal =
    result.kind === ProcessExitKind.SIGNALED &&
    processKind === "thread" &&
    hasLiveDirectoryLeader(transport.directory, logicalPid, pid)
  return claimOutcome(outcome, result, undefined, undefined, localSignal)
}

function announceExit(completion: CompletionContext): void {
  const { pid, transport, notify } = completion
  wakeWorkerProcess(transport)
  settleDirectoryJobLifetimes(transport.directory)
  notify({
    type: WORKER_PROCESS_MESSAGE,
    operation: ProcOperation.EXIT,
    transport,
    targets: [pid],
  })
}

/** Complete the bookkeeping of `winner`. False when the incarnation was collected first. */
export function completeSelectedOutcome(
  completion: CompletionContext,
  winner: ProcessExit,
  retireExecAccess: () => void,
): boolean {
  const {
    pid,
    logicalPid,
    processKind,
    outcome,
    requestedSignal,
    transport,
    source,
    revokeProcess,
  } = completion
  try {
    // These captured controls can be collected after the caller selected its winner.
    // Keep callback errors outside this catch, even when they use the same errno.
    readOutcome(outcome)
    controlLoad(requestedSignal, 0)
  } catch (error) {
    if (!isCollectedProcess(error) || !isInstance(outcome, OutcomeCell) || outcome.valid())
      throw error
    retireExecAccess()
    return false
  }
  const siblings =
    winner.kind === ProcessExitKind.SIGNALED
      ? terminateDirectorySiblings(transport, logicalPid, processKind, winner.code)
      : []
  settleDirectoryJobLifetimes(transport.directory)
  retireExecAccess()
  if (winner.kind !== ProcessExitKind.SIGNALED || !revokeProcess) {
    announceExit(completion)
    return true
  }
  // A failing revocation hook still propagates, but only after the exit is announced. When the
  // notice fails too, both failures propagate together.
  const revocation = revokeProcessTargets(revokeProcess, pid, siblings, source)
  if (!revocation) {
    announceExit(completion)
    return true
  }
  try {
    announceExit(completion)
  } catch (error) {
    rethrowStackExhaustion(error)
    throw new ExitCompletionError(revocation.error, error)
  }
  throw revocation.error
}

/**
 * The selected outcome of this collected incarnation, or the original error when it is not
 * that. The observation lifetime is the boundary: it outlives logical collection, so a parent
 * that selected and reaped first still leaves the result readable, and it ends at native
 * return, after which the slot may hold another process.
 */
function collectedOutcome(completion: CompletionContext, error: unknown): ProcessExit {
  const { outcome, observation } = completion
  if (!isCollectedProcess(error) || !isInstance(outcome, OutcomeCell) || outcome.valid())
    throw error
  // Capturing the observer only on this path costs ordinary clients nothing.
  let observed: ProcessObservation
  try {
    observed = captureProcessObserver(observation).read()
  } catch (failure) {
    rethrowStackExhaustion(failure)
    throw error
  }
  if (observed.kind !== "selected") throw error
  return observed.result
}

/**
 * The one completion path behind `exit` and `defaultSignal`. Only selection runs inside the
 * collection recovery; completion callbacks stay outside it.
 */
export function completeOutcome(
  completion: CompletionContext,
  select: () => ProcessExit | null,
  retireExecAccess: () => void,
): ProcessExit | null {
  let winner: ProcessExit | null
  try {
    winner = select()
  } catch (error) {
    const selected = collectedOutcome(completion, error)
    retireExecAccess()
    return selected
  }
  if (winner) completeSelectedOutcome(completion, winner, retireExecAccess)
  return winner
}
