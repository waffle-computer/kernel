import { isInstance } from "../../proc/intrinsics/core.ts"

const freeze = Object.freeze

/** `runtime_proc.signal(signal, mode)` modes. */
export const RuntimeSignalMode = freeze({
  DEFAULT: 0,
  IGNORE: 1,
  HANDLE: 2,
  RAISE: 3,
  CHECK_FATAL: 4,
  QUERY: 5,
  CRITICAL_ENTER: 6,
  CRITICAL_EXIT: 7,
  CRITICAL_EXIT_DISPATCH: 8,
  /** Terminates the whole process by `SIGABRT`; reads no handler, mask or disposition. */
  ABORT: 9,
} as const)

/** `SIGCHLD` flag bits accepted in bits 8..9 of `runtime_proc.signal(SIGCHLD, mode)`. */
export const RuntimeSignalFlags = freeze({
  NOCLDSTOP: 0x100,
  NOCLDWAIT: 0x200,
  CHLD_MASK: 0x300,
} as const)

/** Flag bit in `runtime_proc.signal_mask(how, ...)` suppressing synchronous host dispatch. */
export const RuntimeSigmaskFlags = freeze({
  NO_DISPATCH: 0x100,
} as const)

/**
 * Byte offsets of the signal record a claim writes. `VAL_HI` and `UID` are one word: only a timer's
 * record has a value's high word, and a timer has no sender.
 */
export const RawSiginfoOffset = freeze({
  CODE: 0,
  PID: 4,
  STATUS: 8,
  VAL_LO: 12,
  VAL_HI: 16,
  UID: 16,
  OVERRUN: 20,
} as const)

/**
 * Size of the record, which every claim writes whole. It never grows: published programs reserve
 * exactly this much on their stack, so a longer record overwrites what they keep behind it.
 */
export const RAW_SIGINFO_BYTES = 24
export const SIGSET_BYTES = 8

/**
 * Canonical Linux-matching syscall restart classes (never cross the Wasm boundary).
 * - `SYS`: restart iff the first handler executed during interruption carried `SA_RESTART`.
 * - `NOINTR`: always restart after handler execution.
 * - `NOHAND`: never restart if any user handler executed (`poll`, `sigsuspend`, `connect`, timed sockets).
 * - `RESTARTBLOCK`: never restart via `SA_RESTART` if any user handler executed (`clock_nanosleep`).
 * - `DOWNLOAD`: restart unless the handlers that ran end a download wait (`endsDownload`). Linux has
 *   no such class: there a file is on a disk, whose waits only a fatal signal ends.
 */
export const RestartClass = freeze({
  SYS: 1,
  NOINTR: 2,
  NOHAND: 3,
  RESTARTBLOCK: 4,
  DOWNLOAD: 5,
} as const)

export type RestartClassValue = (typeof RestartClass)[keyof typeof RestartClass]

/** Return bitmask of guest-exported `__waffle_signal_dispatch() -> i32`. */
export const DispatchFlags = freeze({
  NONE: 0,
  RAN: 1,
  SA_RESTART: 2,
  /** A cancel can act at the interrupted call: it returns `EINTR` whatever the first handler chose. */
  NO_RESTART: 4,
} as const)

/** Maximum nested host signal dispatch frames before deferring further recursion. */
export const MAX_SIGNAL_NESTING = 64

export const SignalDispatchKind = freeze({
  noDispatcher: "no-dispatcher",
  deferred: "deferred",
  capped: "capped",
  dispatched: "dispatched",
} as const)
type DispatchKind = typeof SignalDispatchKind

export type SignalDispatchResult =
  | { readonly kind: DispatchKind["noDispatcher"] }
  | { readonly kind: DispatchKind["deferred"] }
  | { readonly kind: DispatchKind["capped"] }
  | {
      readonly kind: DispatchKind["dispatched"]
      readonly handlersRun: number
      /**
       * Whether the first handler that ran carried `SA_RESTART`. On Linux only the first signal
       * taken meets the interrupted call, so it alone decides whether that call restarts.
       */
      readonly restart: boolean
      /**
       * Whether the program wants out of a wait for a file that is still downloading: a handler
       * without `SA_RESTART` took a signal that asks the program to end, or a cancel can act. Every
       * handler that ran counts, not just the first.
       */
      readonly endsDownload: boolean
    }

/**
 * Internal host sentinel thrown by an interruptible import before committing side effects
 * when interrupted by a deliverable signal. Never crosses the Wasm boundary.
 */
export class RestartError {
  readonly restartClass: RestartClassValue
  constructor(restartClass: RestartClassValue) {
    this.restartClass = restartClass
  }
}

/** Narrow layer-0 handle consumed by `core/` and `browser/worker/` without importing `proc/`. */
export interface SignalDispatcherHandle {
  /** The guest bound a dispatcher, so a handler can still run once a wait has its result. */
  readonly hasDispatcher: boolean
  /** A pending handled signal asks the program to end. */
  readonly endRequestPending: boolean
  /**
   * A handler may be due. Every import asks as it returns, so it is one load of a word bound with
   * the image. It can be true for nothing; `dispatchAfterEffect` looks at the signals themselves.
   */
  readonly deliveryHinted: boolean
  dispatchPendingSignals(): SignalDispatchResult
  dispatchAfterEffect(): void
  recordDeferredRestartClass?(cls: RestartClassValue): void
}

export interface InterruptibleImportOptions {
  /** When false, the handlers run later: in the caller, or as the import returns to the guest. */
  readonly postEffect?: boolean
}

/** Canonical restart decision shared by direct blocking imports and deferred libc wrappers. */
export function shouldRestartInterrupt(
  cls: RestartClassValue,
  outcome: SignalDispatchResult,
): boolean {
  if (outcome.kind !== SignalDispatchKind.dispatched) return false
  return (
    outcome.handlersRun === 0 ||
    cls === RestartClass.NOINTR ||
    (cls === RestartClass.DOWNLOAD && !outcome.endsDownload) ||
    (cls === RestartClass.SYS && outcome.restart)
  )
}

function shouldRetryInterruptedImport(
  dispatcher: SignalDispatcherHandle | undefined,
  cls: RestartClassValue,
): boolean {
  if (!dispatcher) return false
  const outcome = dispatcher.dispatchPendingSignals()
  if (outcome.kind === SignalDispatchKind.deferred) {
    dispatcher.recordDeferredRestartClass?.(cls)
    return false
  }
  return shouldRestartInterrupt(cls, outcome)
}

/**
 * Run the handlers of the pending signals during a wait for a download, and decide whether the wait
 * ends with `EINTR`. The wait may keep its request meanwhile. If it goes on, the download was never
 * interrupted. A handler that leaves by an exception leaves here too, and the wait must then let go.
 * When the handlers cannot run here, because the dispatch is deferred or capped, the wait ends too.
 * A guest that bound no dispatcher has no handler to run: only a pending signal that asks it to end
 * ends the wait.
 */
export function signalsEndDownload(dispatcher: SignalDispatcherHandle): boolean {
  if (!dispatcher.hasDispatcher) return dispatcher.endRequestPending
  return !shouldRetryInterruptedImport(dispatcher, RestartClass.DOWNLOAD)
}

/**
 * One canonical shim restart loop for blocking host imports.
 * - Committed result: runs `dispatchAfterEffect()` (unless `postEffect: false`) and returns intact.
 * - `RestartError(cls)`: dispatches pending signals; raw guests (`no-dispatcher`) immediately return
 *   `onInterrupted()` without looping; deferred critical sections record `cls` and return
 *   `onInterrupted()`; libc guests restart iff `shouldRestartInterrupt(cls, outcome)` is true.
 */
export function runInterruptibleImport<T>(
  dispatcher: SignalDispatcherHandle | undefined,
  op: () => T,
  onInterrupted: () => T,
  options?: InterruptibleImportOptions,
): T {
  const postEffect = options?.postEffect !== false
  for (;;) {
    try {
      const result = op()
      if (postEffect && dispatcher) dispatcher.dispatchAfterEffect()
      return result
    } catch (error) {
      if (!isInstance(error, RestartError)) throw error
      if (shouldRetryInterruptedImport(dispatcher, error.restartClass)) continue
      return onInterrupted()
    }
  }
}
