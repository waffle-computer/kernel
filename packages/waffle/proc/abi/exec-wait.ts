import { EINTR } from "../../core/control/errno.js"
import { signalsEndDownload } from "../../core/control/signal-restart.js"
import { type ControlCells, controlLoad, controlWait } from "../control.js"
import { ArbiterState, readArbiter } from "../directory/arbiter.js"
import { readExecCompletion } from "../exec.js"
import { objectFreeze } from "../intrinsics.ts"
import {
  claimedSignalPending,
  endRequestPending,
  type SignalClaim,
  type SignalTransport,
} from "../signals.js"
import type { SignalDispatcher } from "./signal-dispatcher.js"

// `runtime_proc.exec`: the wait for the page, which may still be downloading the new program.

/** How long an exec that was already withdrawn lets a handler wait; it doubles every time. */
const PATIENCE_MS = objectFreeze({ FIRST: 10, LAST: 1000 } as const)
const { max, min } = Math
const clock = performance.now.bind(performance)

export interface ExecWaitHost {
  readonly dispatcher?: SignalDispatcher
  readonly signalClaim: SignalClaim
  signals(): SignalTransport
  landingPending(): boolean
  isJobStopped?(): boolean
  checkFatal(): void
  /** Parks while the job is stopped. */
  afterJobControlAction(): void
  wait?(milliseconds: number, word: ControlCells, expected: number): void
  /** `ProcessService.withdrawExec` and `abandonExec`. */
  withdraw(completion: SharedArrayBuffer): boolean
  abandon(call: number): void
  /** Release the page-owned completion slot only after `readExecCompletion` confirmed the reply. */
  releaseCompletion?(completion: SharedArrayBuffer): void
  /** A number no other call of this thread has. */
  newCall(): number
  diagnose(diagnostic: string): void
}

/**
 * Repeats `request` until the page answers it or a signal ends the wait. A handled signal or a job
 * stop withdraws the request while the old image can still run on, since a handler may change what
 * the request copied. The page keeps the download for this call alone, because a handler may call exec
 * itself. The call lets go of it however it ends: a `longjmp` or an exit in a handler unwinds it too.
 */
export function execThroughSignals(
  host: ExecWaitHost,
  request: (call: number, patience: number) => number | undefined,
): number {
  const call = host.newCall()
  let withdrawn = false
  let patience = 0
  try {
    for (;;) {
      const result = request(call, patience)
      if (result !== undefined) return result
      withdrawn = true
      patience = min(max(patience * 2, PATIENCE_MS.FIRST), PATIENCE_MS.LAST)
      host.afterJobControlAction()
      if (signalDue(host) && handlersEndDownload(host)) return -EINTR
    }
  } finally {
    if (withdrawn) host.abandon(call)
  }
}

/** Undefined: the request was withdrawn, and the page has rolled it back. */
export function waitExec(
  host: ExecWaitHost,
  wake: Int32Array,
  completion: SharedArrayBuffer,
  patience: number,
): number | undefined {
  const patientUntil = clock() + patience
  let withdrawable = true
  let withdrawn = false
  for (;;) {
    const sequence = controlLoad(wake, 0)
    host.checkFatal()
    const result = readExecCompletion(completion)
    if (result && result.result < 0 && !replacementWon(host)) {
      host.releaseCompletion?.(completion)
      if (withdrawn && result.result === -EINTR) return undefined
      host.diagnose(result.diagnostic)
      host.afterJobControlAction()
      return result.result
    }
    // The rollback gives back what the request staged, so its result is waited for.
    const withdrawIn = withdrawable ? withdrawExecIn(host, patientUntil) : Infinity
    if (withdrawIn <= 0) {
      withdrawable = false
      withdrawn = host.withdraw(completion)
      continue
    }
    sleep(host, wake, sequence, withdrawIn)
  }
}

/** Waits for the end of an image that another thread's exec already replaced. */
export function waitReplaced(host: ExecWaitHost, wake: Int32Array): never {
  for (;;) {
    const sequence = controlLoad(wake, 0)
    host.checkFatal()
    sleep(host, wake, sequence, Infinity)
  }
}

/** Whether an exec of this process has passed the point of no return. */
export function replacementWon(host: ExecWaitHost): boolean {
  const { arbiter } = host.signals()
  return arbiter !== undefined && readArbiter(arbiter).kind !== ArbiterState.RUNNING
}

function sleep(host: ExecWaitHost, wake: Int32Array, sequence: number, milliseconds: number): void {
  if (host.wait) host.wait(milliseconds, wake, sequence)
  else controlWait(wake, 0, sequence, milliseconds)
  host.checkFatal()
}

/** A handler can run now, or the guest runs none and a signal asks it to end. */
function signalDue(host: ExecWaitHost): boolean {
  const { dispatcher } = host
  if (host.landingPending() || dispatcher?.isInCriticalSection) return false
  if (!dispatcher?.hasDispatcher) return endRequestPending(host.signalClaim, host.signals())
  return claimedSignalPending(host.signalClaim, host.signals())
}

/** Runs the handlers that are due. True if the call ends with `EINTR`. */
export function handlersEndDownload(host: ExecWaitHost): boolean {
  if (host.dispatcher) return signalsEndDownload(host.dispatcher)
  return endRequestPending(host.signalClaim, host.signals())
}

/**
 * How long until a stop or a pending handler withdraws the exec. A withdrawn exec starts over, so a
 * timer that fires faster than an exec takes would keep it from ever committing. Handlers therefore
 * wait longer after each withdrawal. A stop, or a signal that asks the program to end, never waits.
 */
function withdrawExecIn(host: ExecWaitHost, patientUntil: number): number {
  if (host.isJobStopped?.()) return 0
  if (!signalDue(host)) return Infinity
  if (endRequestPending(host.signalClaim, host.signals())) return 0
  return patientUntil - clock()
}
