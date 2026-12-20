import { fatalInterrupt } from "../../interrupt/check.js"
import {
  isProcessExecutionTerminated,
  observedProcessExit,
  type ProcessObserver,
} from "../../proc/observation.js"
import { WasiExit } from "../../core/index.js"
import { GuestFault } from "../../core/control/guest-exit.js"
import { ExecutionUnwind } from "../../core/unwind.js"
import { arrayAppend, isInstance } from "../../proc/intrinsics/core.js"
import {
  type OutcomeWord,
  readOutcome,
  SIGNAL_STATUS_BASE,
  waitStatus,
} from "../../proc/outcome.js"
import { describeStartError, wasmExceptionDiagnostic } from "../../proc/start-diagnostic.ts"
import { startFailure } from "../../proc/start-failure.js"
import {
  FIRST_IMAGE_GENERATION,
  ProcessExitKind,
  type ProcessExit,
} from "../../proc/types.js"

import {
  RuntimeWorkerSignal,
  type FaultedResult,
  type RuntimeWorkerMessage,
  type SleepMode,
  type WorkerResult,
  type WorkerTerminalEvent,
} from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

// How a finished runtime Worker reports: its exit or start-failure message to the page, and the
// error text it writes as a diagnostic.

/** The exit status of a first image that failed after entering its program. */
const EXIT_STATUS_FAILURE = 1
/** The exit status of a failure before entry, or of a replacement image that failed. */
const EXIT_STATUS_CANNOT_EXECUTE = 126

/** A fork that failed after its image could no longer go on as it was. */
export class ContinuationFailure extends ExecutionUnwind {}

export function workerFinishResult(
  result: WorkerResult,
  started: boolean,
  generation = FIRST_IMAGE_GENERATION,
) {
  const firstImageEntered = started && generation === FIRST_IMAGE_GENERATION
  const continuationFailure = "error" in result && isInstance(result.error, ContinuationFailure)
  const errorCode =
    firstImageEntered && !continuationFailure ? EXIT_STATUS_FAILURE : EXIT_STATUS_CANNOT_EXECUTE
  const ownCode = "code" in result ? result.code : errorCode
  const replacementFailure = generation > FIRST_IMAGE_GENERATION && "error" in result
  const ownSignal = "signal" in result ? result.signal : undefined
  const startupFailure = "error" in result && !started && !continuationFailure
  const exit: Pick<ProcessExit, "kind" | "code"> =
    ownSignal === undefined
      ? { kind: ProcessExitKind.EXITED, code: ownCode }
      : { kind: ProcessExitKind.SIGNALED, code: ownSignal }
  const ownResult = startupFailure && !replacementFailure ? startFailure(result.error) : exit
  const startupDiagnostic = startupFailure ? describeStartError(result.error) : undefined
  return { ownCode, ownSignal, startupFailure, ownResult, startupDiagnostic, replacementFailure }
}
export function workerCompletionMessage(
  result: WorkerResult,
  completed: ProcessExit,
  state: {
    legacy: boolean
    settled: boolean
    claimed?: boolean
    runtime: boolean
    startupFailure: boolean
    replacementFailure: boolean
    startupDiagnostic?: string
    sleep: SleepMode
    cleanupErrors: string[]
  },
): RuntimeWorkerMessage {
  const code = waitStatus(completed)
  const signal = completed.kind === ProcessExitKind.SIGNALED ? completed.code : undefined
  const report = {
    ...(state.claimed === undefined ? {} : { claimed: state.claimed }),
    ...(state.cleanupErrors.length ? { cleanupErrors: state.cleanupErrors } : {}),
  }
  if (
    "error" in result &&
    (state.replacementFailure ||
      (!state.legacy && !state.settled && completed.kind !== ProcessExitKind.SIGNALED) ||
      (state.runtime && state.startupFailure && completed.kind === ProcessExitKind.START_FAILED))
  ) {
    return {
      type: WorkerMessageType.ERROR,
      code,
      errno: completed.kind === ProcessExitKind.START_FAILED ? completed.error : undefined,
      message: describeStartError(result.error, false),
      diagnostic: state.startupDiagnostic ?? describeStartError(result.error),
      sleep: state.sleep,
      ...report,
    }
  }
  return { type: WorkerMessageType.EXIT, code, signal, sleep: state.sleep, ...report }
}

/** `Name: message` plus the first stack frames. */
export function describeWorkerError(err: unknown): string {
  try {
    return workerErrorText(err)
  } catch {
    return describeStartError(err)
  }
}
function stripErrorHeader(stack: string, err: Error, head: string): string {
  if (stack === head || (err.message === "" && stack === err.name)) return ""
  if (stack.startsWith(`${head}\n`)) return stack.slice(head.length + 1)
  if (stack.startsWith(`${head}\r\n`)) return stack.slice(head.length + 2)
  if (err.message === "" && stack.startsWith(`${err.name}\n`))
    return stack.slice(err.name.length + 1)
  if (err.message === "" && stack.startsWith(`${err.name}\r\n`))
    return stack.slice(err.name.length + 2)
  return stack
}
function workerErrorText(err: unknown): string {
  const exception = wasmExceptionDiagnostic(err)
  if (exception) return exception
  if (!(err instanceof Error)) return String(err)
  const head = `${err.name}: ${err.message}`
  const body = stripErrorHeader(err.stack ?? "", err, head)
  const frames = body
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 15)
  return frames.length ? `${head}\n${frames.map((frame) => `    ${frame}`).join("\n")}` : head
}

/**
 * The interrupt poll's answer for a running image: a fatal signal's code, or the exit another thread
 * or the owner already settled, thrown as the guest's exit; zero while the process runs.
 */
export function pollWasmFatal(
  observer: ProcessObserver | undefined,
  outcome: OutcomeWord | null,
  localOutcome: ProcessExit | null,
  observedOutcome: () => ProcessExit | null,
  checkRetired: () => void,
): number {
  if (!observer) {
    const code = fatalInterrupt(outcome)
    if (code !== 0) return code
    const settled = outcome ? readOutcome(outcome) : localOutcome
    if (settled) throw new WasiExit(waitStatus(settled))
    checkRetired()
    return 0
  }
  const settled = observedOutcome()
  if (settled?.kind === ProcessExitKind.SIGNALED) return settled.code
  if (settled) throw new WasiExit(waitStatus(settled))
  checkRetired()
  return 0
}

/** Preserve the first transport failure across dependent close attempts, including
 * closes that consume an owner-loss exception. Keep independent cleanup errors. */
const CleanupAggregate = AggregateError
export function cleanupReport(failure: () => unknown) {
  const cleanupErrors: string[] = []
  let reportedTransportFailure = false
  const collect = (error: unknown): void => {
    const transportFailure = failure()
    if (transportFailure && error === transportFailure) {
      if (reportedTransportFailure) return
      reportedTransportFailure = true
    }
    if (isInstance(error, CleanupAggregate) && error.errors.length) {
      for (let index = 0; index < error.errors.length; index++) collect(error.errors[index])
      return
    }
    arrayAppend(cleanupErrors, describeWorkerError(error))
  }
  const attempt = (cleanup: () => void): boolean => {
    try {
      cleanup()
      return true
    } catch (error) {
      collect(error)
      return false
    }
  }

  return {
    cleanupErrors,
    attempt,
    collect,
    diagnostic(error: unknown) {
      collect(error)
      if (failure()) reportedTransportFailure = true
    },
  }
}

/**
 * The stack may have run out halfway through a change to shared state. Cleanup here would build on
 * that, so this image only reports its end, and the page stops it as it stops a killed Worker.
 */
export function reportFaultedWorker<D>(
  result: FaultedResult,
  select: (result: FaultedResult) => D,
  publish: (
    result: FaultedResult,
    decision: D,
    released: boolean,
    cleanupErrors: string[],
    attempt: (cleanup: () => void) => boolean,
  ) => void,
  claimSignal: (signal: number) => void,
): void {
  try {
    publish(result, select(result), false, [], (cleanup) => {
      cleanup()
      return true
    })
  } catch (error) {
    // The page learns of the end from this Worker's error event, and how it ended from the claim.
    claimSignal(result.signal)
    throw error
  }
}

/** Classifies a thrown value into an exited/signaled `WorkerResult`, or null for an ordinary error. */
export function workerTerminalResult(
  error: unknown,
  processSignalExit: (abstract new (...args: never[]) => { readonly signal: number }) | undefined,
  terminalSignal: ((error: unknown) => number | undefined) | undefined,
): Extract<WorkerResult, { code: number }> | null {
  if (isInstance(error, WasiExit)) return { code: error.code }
  if (isInstance(error, GuestFault))
    return { code: SIGNAL_STATUS_BASE + error.signal, signal: error.signal, faulted: true }
  const signal =
    isInstance(error, RuntimeWorkerSignal) ||
    (processSignalExit && isInstance(error, processSignalExit))
      ? error.signal
      : terminalSignal?.(error)
  return signal === undefined ? null : { code: SIGNAL_STATUS_BASE + signal, signal }
}

/** Handles `finishError` for a thrown exception in worker bootstrap. */
export function finishWorkerError(options: {
  readonly error: unknown
  readonly observer: ProcessObserver | undefined
  readonly terminalResult: (error: unknown) => Extract<WorkerResult, { code: number }> | null
  readonly markTerminated: () => void
  readonly recordLocalOutcome: (outcome: ProcessExit) => void
  readonly finish: (result: WorkerResult) => void
}): void {
  const { error, observer, terminalResult, markTerminated, recordLocalOutcome, finish } = options
  if (observer && isProcessExecutionTerminated(error, observer)) {
    markTerminated()
    finish({ code: 0 })
    return
  }
  if (observer && observedProcessExit(error, observer)) {
    const result = observedProcessExit(error, observer)!
    recordLocalOutcome(result)
    finish({
      code: waitStatus(result),
      signal: result.kind === ProcessExitKind.SIGNALED ? result.code : undefined,
    })
    return
  }
  finish(terminalResult(error) ?? { error })
}

/** Handles global Worker `error` / `unhandledrejection` terminal events. */
export function handleWorkerTerminalEvent(options: {
  readonly event: WorkerTerminalEvent
  readonly rawError: unknown
  readonly endedBy: (error: unknown) => unknown
  readonly observer: ProcessObserver | undefined
  readonly terminalResult: (error: unknown) => Extract<WorkerResult, { code: number }> | null
  readonly markTerminated: () => void
  readonly finish: (result: WorkerResult) => void
}): void {
  const { event, rawError, endedBy, observer, terminalResult, markTerminated, finish } = options
  const error = endedBy(rawError)
  if (observer && isProcessExecutionTerminated(error, observer)) {
    markTerminated()
    event.preventDefault()
    finish({ code: 0 })
    return
  }
  const result = terminalResult(error)
  if (!result) return
  event.preventDefault()
  finish(result)
}
