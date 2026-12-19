import { allocateSharedControl } from "../memory/control.ts"
import {
  ArrayBufferConstructor,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  BigInt64ArrayConstructor,
  BigIntConstructor,
  isInstance,
  isSharedArrayBuffer,
  isInt32Array,
  Int32ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayLength,
  WeakMapConstructor,
  weakMapGet,
  weakMapSet,
} from "./intrinsics.ts"
import {
  type ControlCells,
  TaggedCells,
  controlLoad,
  packedControl,
  controlStore,
  controlCas,
  controlCasCommitted,
  controlNotify,
} from "./control.ts"
import { NO_THREAD_SIGNAL } from "../core/control/park-lane.ts"
import { SIGNAL_STATE_WORDS } from "./directory/admission.ts"
import { type OutcomeWord, claimOutcome, readOutcome } from "./outcome.ts"

import {
  ProcessExitKind,
  ProcessErrno,
  ProcessError,
  Signal,
  checkedSignal,
  type ProcessExit,
} from "./types.ts"

/** Shared ABI: cell zero is reserved; signal numbers 1..64 index their own cell. Each cell holds
 * the signal's disposition, its one pending delivery, and whether the process's signal mask
 * blocks it. All three share the cell so a single CAS observes them together: no stale view
 * of one can authorize a terminal claim on another. Every change that can deliver a signal (a
 * delivery, a disposition change, an unblocking or an exec reset) goes through `deliverCell`,
 * which returns any default action it claims; only SIGKILL and the explicit `default_signal`
 * import end a process without it. Every other change goes through `updateCell`, which claims
 * nothing. */
export const SignalDisposition = objectFreeze({ DEFAULT: 0, IGNORE: 1, HANDLE: 2 })
export const SIGNAL_PENDING = 4
export const SIGNAL_BLOCKED = 8
/** Set by `confirmDirectoryProcess` before `confirmed = 1` so no publication CAS can match after exit confirmation or collection. */
export const SIGNAL_SEALED = 16
/** The process owner holds this pending signal's siginfo, for the process or its main thread alone
 * (distinct from `SIGNAL_PENDING`, whose siginfo the cell itself implies). Only the owner's store
 * writes it (`PendingSignals`): a change that delivers or discards the signal reports it, and the
 * bit goes once the owner has dropped the records. */
export const SIGNAL_QUEUED_PENDING = 32
/** Exec bars handler claims without closing the cell to new publications. */
const SIGNAL_CLAIM_FENCED = 64
/** ProcessOwner bars consuming a pre-published exit `SIGCHLD` before `confirmed = 1`. */
const SIGNAL_CONFIRM_FENCED = 128
const SIGNAL_DISPOSITION_PRESERVED =
  SIGNAL_BLOCKED | SIGNAL_QUEUED_PENDING | SIGNAL_CLAIM_FENCED | SIGNAL_CONFIRM_FENCED
export const SIGNAL_ANY_PENDING = SIGNAL_PENDING | SIGNAL_QUEUED_PENDING
const DISPOSITION_MASK = 3
/** Sentinel in `jobStopAck` while a memory-group member is parked inside native `Atomics.wait`. */
export const JOB_STOP_ACK_FUTEX = -1
const JOB_STOP_SIG_MASK = 0x7f
export const JOB_CONTROL_SIGNALS_MASK =
  (1n << BigIntConstructor(Signal.SIGCONT - 1)) |
  (1n << BigIntConstructor(Signal.SIGSTOP - 1)) |
  (1n << BigIntConstructor(Signal.SIGTSTP - 1)) |
  (1n << BigIntConstructor(Signal.SIGTTIN - 1)) |
  (1n << BigIntConstructor(Signal.SIGTTOU - 1))
export const STOP_SIGNALS = objectFreeze([
  Signal.SIGSTOP,
  Signal.SIGTSTP,
  Signal.SIGTTIN,
  Signal.SIGTTOU,
])
export function encodeJobStop(signal: number, stopToken: number): number {
  return (signal & JOB_STOP_SIG_MASK) | ((stopToken & 0x1ffffff) << 7)
}
export function jobStopSignal(word: number): number {
  return word & JOB_STOP_SIG_MASK
}
export function jobStopToken(word: number): number {
  return word >>> 7
}
export function isJobStopped(transport: Pick<SignalTransport, "jobStop">): boolean {
  return (
    transport.jobStop !== undefined && (controlLoad(transport.jobStop, 0) & JOB_STOP_SIG_MASK) !== 0
  )
}
export function stopsByDefault(signal: number): boolean {
  return (
    signal === Signal.SIGSTOP ||
    signal === Signal.SIGTSTP ||
    signal === Signal.SIGTTIN ||
    signal === Signal.SIGTTOU
  )
}
/** For a validated signal number, only KILL and STOP bypass the action table. */
export function isCatchableSignal(signal: number): boolean {
  return signal !== Signal.SIGKILL && signal !== Signal.SIGSTOP
}

export function isJobControlSignal(signal: number): boolean {
  return signal === Signal.SIGCONT || stopsByDefault(signal)
}
const localSignalScopes = new WeakMapConstructor<object, (pid: number) => boolean>()
const fatalSignalPruners = new WeakMapConstructor<object, () => void>()
/** Register a process service's predicate for whether a self-signal on `pid` is row-local. */
export function registerLocalSignalScope(service: object, check: (pid: number) => boolean): void {
  weakMapSet(localSignalScopes, service, check)
}
export function isLocalSignalScopeFor(service: object, pid: number): boolean {
  const check = weakMapGet(localSignalScopes, service)
  return check ? check(pid) : false
}
/** Register a supervisor's pruner for retired logical-process fatal entries. */
export function registerSupervisorFatalPruner(supervisor: object, prune: () => void): void {
  weakMapSet(fatalSignalPruners, supervisor, prune)
}
export function pruneSupervisorFatalSignals(supervisor: object): void {
  weakMapGet(fatalSignalPruners, supervisor)?.()
}
/** 32 and 33 own no signal; mask scans skip them. */
function signalCell(signal: number): boolean {
  return signal !== 32 && signal !== 33
}
/** The bit `signal` takes in a 64-bit signal set (bit `signal - 1`). */
export function signalBit(signal: number): bigint {
  return 1n << BigIntConstructor(signal - 1)
}
/** The signal a set's lowest bit names, or 0 for the empty set. */
export function lowestSignal(set: bigint): number {
  if (set === 0n) return 0
  let signal = 1
  while ((set & signalBit(signal)) === 0n) signal++
  return signal
}

/** Linux next_signal prefers these numbers even for a process-directed kill. */
const SYNCHRONOUS_MASK =
  signalBit(Signal.SIGILL) |
  signalBit(Signal.SIGTRAP) |
  signalBit(Signal.SIGBUS) |
  signalBit(Signal.SIGFPE) |
  signalBit(Signal.SIGSEGV) |
  signalBit(Signal.SIGSYS)

/** Linux takes the lowest synchronous signal if present, otherwise the lowest signal. */
export function nextDefaultSignal(set: bigint): number {
  if (set === 0n) return 0
  return lowestSignal(set & SYNCHRONOUS_MASK || set)
}

const END_REQUESTS =
  signalBit(Signal.SIGINT) |
  signalBit(Signal.SIGTERM) |
  signalBit(Signal.SIGHUP) |
  signalBit(Signal.SIGQUIT)
export const SignalMaskHow = objectFreeze({ BLOCK: 0, UNBLOCK: 1, SETMASK: 2 })

export function createSignalState(source?: ControlCells | SharedArrayBuffer): ControlCells {
  const state =
    isInstance(source, TaggedCells) || isInt32Array(source)
      ? source
      : new Int32ArrayConstructor(
          source ??
            allocateSharedControl(SIGNAL_STATE_WORDS * Int32ArrayConstructor.BYTES_PER_ELEMENT),
        )
  if (
    !isSharedArrayBuffer(isInstance(state, TaggedCells) ? state.buffer : typedArrayBuffer(state)) ||
    (isInstance(state, TaggedCells) ? state.length : typedArrayLength(state)) !== SIGNAL_STATE_WORDS
  )
    throw new TypeError(`signal state must be ${SIGNAL_STATE_WORDS} shared int32 cells`)
  return state
}
export function checkedSignalNumber(signal: number): number {
  return checkedSignal(signal)
}
/** True when `signal`'s default action terminates the process. */
export function defaultSignalTerminates(signal: number): boolean {
  checkedSignalNumber(signal)
  return terminatesByDefault(signal)
}
/**
 * Whether a user or a supervisor sends `signal` to ask a program to end. Only these, when a handler
 * takes them without `SA_RESTART`, end a wait for a download, which on Linux would be a disk wait that
 * no handled signal ends. A child's exit, a timer or a window resize says nothing about the wait.
 */
export function asksToEnd(signal: number): boolean {
  return (signalBit(signal) & END_REQUESTS) !== 0n
}
/** Unchecked: `signal` names a cell. Ignore-default and stop-default signals never terminate. */
function terminatesByDefault(signal: number): boolean {
  return (
    signal !== Signal.SIGCHLD &&
    signal !== Signal.SIGCONT &&
    signal !== Signal.SIGURG &&
    signal !== Signal.SIGWINCH &&
    !stopsByDefault(signal)
  )
}
export function signalDisposition(state: ControlCells, signal: number): number {
  checkedSignalNumber(signal)
  return controlLoad(state, signal) & DISPOSITION_MASK
}
/** Whether a pending delivery survives at this disposition once it is not blocked: a handler,
 * terminating default, or stop default keeps it; ignoring it discards it. */
function keepsPending(signal: number, disposition: number): boolean {
  return (
    disposition === SignalDisposition.HANDLE ||
    (disposition === SignalDisposition.DEFAULT &&
      (terminatesByDefault(signal) || stopsByDefault(signal)))
  )
}
/**
 * The one rule that authorizes a terminal claim. `cell` must be the value the claiming CAS
 * installs: a terminating default with a pending delivery that is not blocked. A load, or any
 * earlier classification, never authorizes a claim, because the image may have discarded the
 * delivery and unblocked the signal since.
 */
function claimsDefaultAction(signal: number, cell: number): boolean {
  return (
    (cell & SIGNAL_SEALED) === 0 &&
    (cell & DISPOSITION_MASK) === SignalDisposition.DEFAULT &&
    (cell & SIGNAL_BLOCKED) === 0 &&
    (cell & SIGNAL_ANY_PENDING) !== 0 &&
    terminatesByDefault(signal)
  )
}
/** Same single-CAS authorization rule for default job-stop signals (19..22). */
function claimsStopAction(signal: number, cell: number): boolean {
  return (
    (cell & SIGNAL_SEALED) === 0 &&
    (cell & DISPOSITION_MASK) === SignalDisposition.DEFAULT &&
    (cell & SIGNAL_BLOCKED) === 0 &&
    (cell & SIGNAL_ANY_PENDING) !== 0 &&
    stopsByDefault(signal)
  )
}
interface CellChange {
  readonly previous: number
  readonly next: number
}
/**
 * Replace one cell with `update(previous)` in a single CAS, leaving a sealed cell alone. It never
 * claims a default action: a delivery this change leaves pending waits for the `deliverCell` that
 * acts on it. A change that does not alter the cell needs no CAS.
 */
function updateCell(
  state: ControlCells,
  signal: number,
  update: (previous: number) => number,
): CellChange {
  for (;;) {
    const previous = controlLoad(state, signal)
    const next = previous & SIGNAL_SEALED ? previous : update(previous)
    if (next === previous || controlCasCommitted(state, signal, previous, next))
      return { previous, next }
  }
}
/** A change and the default action its CAS claimed. The caller must carry the action out. */
interface CellDelivery extends CellChange {
  readonly fatal: boolean
  readonly stop: boolean
}
/**
 * `updateCell` for a change that can deliver the signal. When the updated cell meets
 * `claimsDefaultAction` or `claimsStopAction`, the same CAS consumes a standard delivery, so a
 * delivery authorizes at most one default action, and the caller gets it in `fatal` or `stop`. The
 * owner, the only one to deliver a queued one, then drops its records in the same turn. A change
 * that does not alter the cell delivers nothing: what an exec seal leaves pending and unblocked
 * stays there for the exec reset.
 */
function deliverCell(
  state: ControlCells,
  signal: number,
  update: (previous: number) => number,
  protectedInit = false,
): CellDelivery {
  for (;;) {
    const previous = controlLoad(state, signal)
    const updated = previous & SIGNAL_SEALED ? previous : update(previous)
    if (updated === previous) return { previous, next: previous, fatal: false, stop: false }
    const fatal = !protectedInit && claimsDefaultAction(signal, updated)
    const stop = !protectedInit && !fatal && claimsStopAction(signal, updated)
    const next = fatal || stop ? updated & ~SIGNAL_PENDING : updated
    // A claim can put back the very value it read. It still needs the CAS, which orders it
    // against every other writer of the cell.
    if (controlCasCommitted(state, signal, previous, next)) return { previous, next, fatal, stop }
  }
}
/** Clear only `SIGNAL_PENDING` on one signal cell (e.g. opposing stop/continue generation). */
export function clearSignalPendingBit(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): void {
  updateCell(state, signal, (cell) => cell & ~SIGNAL_PENDING)
  if (interrupt) releaseHint(state, signal, interrupt)
}
/** Clear only `SIGNAL_QUEUED_PENDING` on one signal cell (when the owner's queue for it empties). */
export function clearQueuedPendingBit(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): void {
  updateCell(state, signal, (cell) => cell & ~SIGNAL_QUEUED_PENDING)
  if (interrupt) releaseHint(state, signal, interrupt)
}
const NO_SIGNAL = 0
// Only the thread that began a scan may finish it. Both states keep returning imports checking
// the cells. A publisher must invalidate even a scan of the very same signal number.
const SCANNING = -1
const REPUBLISHED = -2

/** Arm a vacant hint, or tell a concurrent scan it can no longer clear the word. */
export function armSignalHint(interrupt: ControlCells, signal: number): void {
  while (controlCas(interrupt, 0, NO_SIGNAL, signal) === SCANNING) {
    if (controlCas(interrupt, 0, SCANNING, REPUBLISHED) === SCANNING) return
  }
}

function releaseHint(state: ControlCells, signal: number, interrupt: ControlCells): void {
  if (signal === Signal.SIGKILL) return
  if (controlCas(interrupt, 0, signal, SCANNING) !== signal) return
  const next = lowestDeliverable(state)
  if (controlCas(interrupt, 0, SCANNING, next) === REPUBLISHED) {
    // Keep a conservative hint until the image checks it. Never overwrite a fatal wake.
    controlCas(interrupt, 0, REPUBLISHED, signal)
  }
}

/** Only a nonempty hint calls for a second look at the pending cells and the fatal outcome. */
export function retireSignalHint(state: ControlCells, interrupt: ControlCells): boolean {
  const hint = controlLoad(interrupt, 0)
  if (hint === NO_SIGNAL) return false
  if (hint > NO_SIGNAL) releaseHint(state, hint, interrupt)
  return true
}
/** What a disposition change does to a pending signal: nothing, a fatal default, or a job stop. */
export const SignalDispositionOutcome = objectFreeze({
  NONE: "none",
  FATAL: "fatal",
  STOP: "stop",
} as const)
export type SignalDispositionOutcome =
  (typeof SignalDispositionOutcome)[keyof typeof SignalDispositionOutcome]
/** What publishing a signal to a process did. `SEALED` is internal to delivery: callers see
 * `SETTLED`. Only a signal an image sends itself is `FENCED`: an exec sealed the image first. */
export const SignalAction = objectFreeze({
  DEFAULT: "default",
  STOP: "stop",
  IGNORE: "ignore",
  HANDLED: "handled",
  BLOCKED: "blocked",
  SEALED: "sealed",
  FENCED: "fenced",
  SETTLED: "settled",
} as const)
export type SignalAction = (typeof SignalAction)[keyof typeof SignalAction]
export type PublishedSignalAction = Exclude<SignalAction, typeof SignalAction.SETTLED>
/** Change one signal's disposition and report whether an unblocked pending delivery triggered
 * a default fatal or job-stop action. SIGKILL and SIGSTOP reject disposition changes with EINVAL. */
export function applySignalDisposition(
  state: ControlCells,
  signal: number,
  disposition: number,
  interrupt?: ControlCells,
): SignalDispositionOutcome {
  checkedSignalNumber(signal)
  if (
    signal === Signal.SIGKILL ||
    signal === Signal.SIGSTOP ||
    !Number.isInteger(disposition) ||
    disposition < 0 ||
    disposition > 2
  ) {
    throw new ProcessError(ProcessErrno.INVAL, "invalid signal disposition")
  }
  const kept = keepsPending(signal, disposition)
    ? SIGNAL_PENDING | SIGNAL_DISPOSITION_PRESERVED
    : SIGNAL_DISPOSITION_PRESERVED
  const { fatal, stop } = deliverCell(state, signal, (previous) => disposition | (previous & kept))
  if (interrupt && disposition !== SignalDisposition.HANDLE) releaseHint(state, signal, interrupt)
  else if (interrupt) rearmPendingSignal(state, interrupt)
  if (fatal) return SignalDispositionOutcome.FATAL
  return stop ? SignalDispositionOutcome.STOP : SignalDispositionOutcome.NONE
}
/**
 * `applySignalDisposition` for a host without job control: it cannot carry out a stop, so a
 * change that makes one due throws `ENOTSUP`. The caller must synchronously claim the default
 * terminal outcome when this returns true.
 */
export function setSignalDisposition(
  state: ControlCells,
  signal: number,
  disposition: number,
  interrupt?: ControlCells,
): boolean {
  const outcome = applySignalDisposition(state, signal, disposition, interrupt)
  if (outcome === SignalDispositionOutcome.STOP)
    throw new ProcessError(ProcessErrno.NOTSUP, "a stop signal became due without job control")
  return outcome === SignalDispositionOutcome.FATAL
}

/** Every signal a handler or mask can take: all but `SIGKILL`, `SIGSTOP` and the unowned cells. */
export const CATCHABLE_SIGNALS_MASK: bigint = (() => {
  let mask = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    mask |= signalBit(signal)
  }
  return mask
})()
/** Own-memory members and their shared secondaries always block every catchable signal. */
export function fixedSignalMask(how: number, set: bigint | undefined): bigint {
  if (set === undefined || how === SignalMaskHow.BLOCK) return CATCHABLE_SIGNALS_MASK
  if (how !== SignalMaskHow.UNBLOCK && how !== SignalMaskHow.SETMASK)
    throw new ProcessError(ProcessErrno.INVAL, "invalid signal mask operation")
  const kept = how === SignalMaskHow.UNBLOCK ? CATCHABLE_SIGNALS_MASK & ~set : set
  if ((kept & CATCHABLE_SIGNALS_MASK) !== CATCHABLE_SIGNALS_MASK)
    throw new ProcessError(
      ProcessErrno.INVAL,
      "an own-memory member cannot unblock catchable signals",
    )
  return CATCHABLE_SIGNALS_MASK
}

/** The process's signal mask as a 64-bit set, bit `signal - 1`, read from the cells. */
export function signalMask(state: ControlCells): bigint {
  let mask = 0n
  for (let signal = 1; signal <= 64; signal++)
    if (signalCell(signal) && controlLoad(state, signal) & SIGNAL_BLOCKED) mask |= signalBit(signal)
  return mask
}
/** Signals that are both blocked and pending (standard or queued), as sigpending reports them. */
export function blockedPendingSignals(state: ControlCells): bigint {
  let pending = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    const cell = controlLoad(state, signal)
    if ((cell & SIGNAL_BLOCKED) !== 0 && (cell & SIGNAL_ANY_PENDING) !== 0) {
      pending |= signalBit(signal)
    }
  }
  return pending
}
/** Catchable signals pending on the process, standard or timer, whether its mask blocks them or not. */
export function pendingSignalBits(state: ControlCells): bigint {
  let pending = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    if ((controlLoad(state, signal) & SIGNAL_ANY_PENDING) !== 0) pending |= signalBit(signal)
  }
  return pending
}
export interface SignalMaskChange {
  /** The mask before the change. */
  readonly previous: bigint
  /** The highest-priority terminating signal this change unblocked. The caller claims its outcome. */
  readonly fatal: number
  /** Present when an unblocked default stop signal was consumed (and no fatal signal won). */
  readonly stop?: number
  /** Queued signals this change unblocked without a handler: the owner drops their records. */
  readonly consumedQueuedSignals?: readonly number[]
}
/**
 * Change the mask as sigprocmask's `how` asks and return the previous one. The CAS that
 * clears a signal's blocked bit also sees its disposition and pending delivery: it discards a
 * delivery the disposition ignores, re-arms a handled wake hint, returns a terminating default
 * in `fatal`, and returns a default stop in `stop`. SIGKILL and SIGSTOP never take the bit.
 */
export function changeSignalMask(
  state: ControlCells,
  how: number,
  set: bigint,
  interrupt?: ControlCells,
  mainPending = 0n,
): SignalMaskChange {
  if (how !== SignalMaskHow.BLOCK && how !== SignalMaskHow.UNBLOCK && how !== SignalMaskHow.SETMASK)
    throw new ProcessError(ProcessErrno.INVAL, "invalid signal mask operation")
  let previousMask = 0n,
    fatalSignals = 0n,
    stop = 0
  let consumedQueuedSignals: number[] | undefined
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    const bit = signalBit(signal)
    const blocked = blockedAfter(how, (set & bit) !== 0n)
    const unblockable = signal === Signal.SIGKILL || signal === Signal.SIGSTOP
    const {
      previous,
      next,
      fatal: claimsFatal,
      stop: claimsStop,
    } = deliverCell(state, signal, (cell) => {
      // An exec seal froze the mask the new image starts with; the old image no longer changes it.
      const frozen = (cell & SIGNAL_CLAIM_FENCED) !== 0
      if (blocked === undefined || unblockable || frozen) return cell
      return blocked ? cell | SIGNAL_BLOCKED : unblockedCell(signal, cell)
    })
    if (previous & SIGNAL_BLOCKED) previousMask |= bit
    if (claimsFatal) fatalSignals |= bit
    if (claimsStop) stop ||= signal
    if ((previous & SIGNAL_BLOCKED) === 0 || (next & SIGNAL_BLOCKED) !== 0) continue
    if ((next & DISPOSITION_MASK) === SignalDisposition.HANDLE) {
      if (isDeliverableCell(next) && interrupt) armSignalHint(interrupt, signal)
      continue
    }
    if ((next & SIGNAL_QUEUED_PENDING) === 0) continue
    // Lazy: every sigprocmask runs this, and almost none consume a queued signal.
    consumedQueuedSignals ??= []
    consumedQueuedSignals.push(signal)
  }
  return {
    previous: previousMask,
    // Linux dequeues a thread's own signals before shared ones. Only a winning CAS counts.
    fatal: nextDefaultSignal(fatalSignals & mainPending || fatalSignals),
    ...(stop ? { stop } : {}),
    ...(consumedQueuedSignals ? { consumedQueuedSignals } : {}),
  }
}
/** The signal's new blocked state, or undefined when this change leaves it alone. */
function blockedAfter(how: number, named: boolean): boolean | undefined {
  if (how === SignalMaskHow.SETMASK) return named
  if (!named) return undefined
  return how === SignalMaskHow.BLOCK
}
function unblockedCell(signal: number, cell: number): number {
  const next = cell & ~SIGNAL_BLOCKED
  return keepsPending(signal, next & DISPOSITION_MASK) ? next : next & ~SIGNAL_PENDING
}
/** Optional POSIX spawn signal attributes applied before child publication. */
export interface SpawnSignalInit {
  /** Inherit parent's `SIG_IGN` dispositions unless reset by `signalDefault`. */
  readonly inheritIgnored?: boolean
  /** `POSIX_SPAWN_SETSIGMASK`: replace the child's initial signal mask. */
  readonly signalMask?: bigint
  /** `POSIX_SPAWN_SETSIGDEF`: force named signals back to `SIG_DFL`. */
  readonly signalDefault?: bigint
}

/** Give an unpublished child its initial dispositions and mask; its cells must have no pending
 * deliveries. Only the cells' creator calls this, once, before publication. */
export function initializeSpawnSignals(
  child: ControlCells,
  parentMask: bigint,
  init?: SpawnSignalInit,
  parentIgnored = 0n,
): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (signalCell(signal) && controlLoad(child, signal) & SIGNAL_ANY_PENDING)
      throw new ProcessError(ProcessErrno.INVAL, "spawn signal state has pending deliveries")
  }
  if (parentIgnored !== 0n) {
    const inherited = parentIgnored & ~(init?.signalDefault ?? 0n)
    for (let signal = 1; signal <= 64; signal++) {
      if (!signalCell(signal) || !isCatchableSignal(signal)) continue
      if ((inherited & signalBit(signal)) === 0n) continue
      updateCell(child, signal, (cell) => (cell & ~DISPOSITION_MASK) | SignalDisposition.IGNORE)
    }
  }
  changeSignalMask(child, SignalMaskHow.SETMASK, init?.signalMask ?? parentMask)
}

/** The signal state of a secondary that calls exec. Main's is already in the process cells. */
export interface ExecCallerSignals {
  readonly mask: bigint
  /** Signals pending on the thread itself, sent by `thread_kill`. */
  readonly pending: bigint
}

/**
 * The cell the exec seal installs. The caller becomes the process's only thread, so its mask
 * replaces main's. The owner moves its private records to main's set in the same turn.
 * A delivery its mask leaves unblocked stays pending for the exec reset to act on.
 */
function sealedExecCell(signal: number, cell: number, caller?: ExecCallerSignals): number {
  if (!caller) return cell | SIGNAL_CLAIM_FENCED
  const bit = signalBit(signal)
  const pending = (caller.pending & bit) === 0n ? cell : cell | SIGNAL_QUEUED_PENDING
  const blocked = (caller.mask & bit) !== 0n
  const masked = blocked ? pending | SIGNAL_BLOCKED : unblockedCell(signal, pending)
  return masked | SIGNAL_CLAIM_FENCED
}

/**
 * Order each old-image claim against the exec seal on the exact word it compares, and install
 * a secondary caller's mask and pending signals in the same write.
 * Publication, including default fatal and job control actions, stays live throughout.
 */
export function fenceSignalClaims(state: ControlCells, caller?: ExecCallerSignals): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL || signal === Signal.SIGSTOP) continue
    for (;;) {
      const cell = controlLoad(state, signal)
      if (cell & (SIGNAL_SEALED | SIGNAL_CLAIM_FENCED)) break
      if (controlCasCommitted(state, signal, cell, sealedExecCell(signal, cell, caller))) break
    }
  }
}

/**
 * Bar synchronous consumption of `signal` while ProcessOwner publishes a blocked exit
 * notification ahead of `confirmed = 1`, without hiding it from `sigpending`.
 */
export function fenceSignalConfirm(state: ControlCells, signal: number): void {
  checkedSignalNumber(signal)
  for (;;) {
    const cell = controlLoad(state, signal)
    if (cell & (SIGNAL_SEALED | SIGNAL_CONFIRM_FENCED)) return
    if (controlCasCommitted(state, signal, cell, cell | SIGNAL_CONFIRM_FENCED)) return
  }
}

/** Release `fenceSignalConfirm` after `confirmed = 1` (or auto-reap) has published. */
export function unfenceSignalConfirm(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): void {
  checkedSignalNumber(signal)
  for (;;) {
    const cell = controlLoad(state, signal)
    if ((cell & SIGNAL_SEALED) !== 0 || (cell & SIGNAL_CONFIRM_FENCED) === 0) return
    if (controlCasCommitted(state, signal, cell, cell & ~SIGNAL_CONFIRM_FENCED)) {
      if (interrupt) rearmPendingSignal(state, interrupt)
      return
    }
  }
}

export interface ExecSignalResetResult {
  readonly fatal: number
  readonly stop: number
}
/**
 * Exec keeps ignored signals and restores handled signals to their default action in ascending
 * signal order. When `transport` is provided, the lowest unblocked pending terminating signal
 * claims its fatal outcome immediately before any later signal cell is reset.
 */
export function resetImageSignalsWithStop(
  state: ControlCells,
  interrupt: ControlCells,
  transport?: SignalTransport,
): ExecSignalResetResult {
  let fatal = 0
  let stop = 0
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal)) continue
    const outcome = resetExecCell(state, signal, interrupt)
    if (outcome === SignalDispositionOutcome.FATAL && !fatal) {
      fatal = signal
      if (transport) claimExecResetOutcome(transport, signal)
    } else if (outcome === SignalDispositionOutcome.STOP && !stop) {
      stop = signal
    }
  }
  return { fatal, stop }
}
function claimExecResetOutcome(transport: SignalTransport, signal: number): void {
  const killed = controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL
  const code = killed ? Signal.SIGKILL : signal
  const winner = claimOutcome(transport.outcome, { kind: ProcessExitKind.SIGNALED, code })
  if (winner.kind === ProcessExitKind.SIGNALED) publishWake(transport, winner.code)
}
/**
 * Forcefully claim a fatal signaled outcome on an unexited sibling execution row when its
 * logical process is terminated by a group signal, bypassing per-row signal masks/handlers.
 * Returns true if this row transitioned to a signaled outcome (or already needed a KILL wake).
 */
export function terminateSignal(transport: SignalTransport, signal: number): boolean {
  checkedSignalNumber(signal)
  const settled = readOutcome(transport.outcome)
  if (settled) {
    if (settled.kind === ProcessExitKind.SIGNALED && settled.code === Signal.SIGKILL)
      publishWake(transport, Signal.SIGKILL)
    return false
  }
  const killed = controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL
  const code = killed ? Signal.SIGKILL : signal
  const winner = claimOutcome(transport.outcome, { kind: ProcessExitKind.SIGNALED, code })
  if (winner.kind !== ProcessExitKind.SIGNALED) return false
  publishWake(transport, winner.code)
  return true
}
/** 24-byte signal snapshot transferred from a fork child into owner turn C of `FORK_EXEC`. */
export interface ForkExecSignalInit {
  readonly signalMask: bigint
  readonly signalIgnore: bigint
  readonly signalPending: bigint
}

/**
 * Shared per-cell exec transition rule used by both same-PID `resetImageSignals` and owner
 * `initializeForkExecSignals`: `IGNORE` stays `IGNORE`, `HANDLE` resets to `DEFAULT`, blocked
 * state stays (except unblockable `SIGKILL`/`SIGSTOP`), blocked pending signals survive, and
 * unblocked pending signals survive only when `keepsPending` allows them (authorizing a fatal
 * claim via `claimsDefaultAction`).
 */
function execTransitionUpdatedCell(signal: number, cell: number): number {
  const prevDisposition = cell & DISPOSITION_MASK
  const newDisposition =
    prevDisposition === SignalDisposition.IGNORE && signal !== Signal.SIGKILL
      ? SignalDisposition.IGNORE
      : SignalDisposition.DEFAULT
  const unblockable = signal === Signal.SIGKILL || signal === Signal.SIGSTOP
  const blocked = !unblockable && (cell & SIGNAL_BLOCKED) !== 0 ? SIGNAL_BLOCKED : 0
  if (blocked !== 0) return newDisposition | blocked | (cell & SIGNAL_ANY_PENDING)
  if ((cell & SIGNAL_PENDING) === 0) return newDisposition
  return keepsPending(signal, newDisposition) ? newDisposition | SIGNAL_PENDING : newDisposition
}

/** Process dispositions, `SIGCHLD` flags, and calling thread's logical mask captured at a fork cut. */
export interface ForkSignalSnapshot {
  readonly signalIgnore: bigint
  readonly signalHandle: bigint
  readonly signalMask: bigint
  readonly sigchldFlags: number
}

/** Capture process signal dispositions, `SIGCHLD` flags, and caller mask at a fenced fork cut. */
export function snapshotForkSignals(
  parentState: ControlCells,
  callerMask: bigint,
  sigchldFlags: number,
): ForkSignalSnapshot {
  let signalIgnore = 0n
  let signalHandle = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    const disposition = controlLoad(parentState, signal) & DISPOSITION_MASK
    const bit = signalBit(signal)
    if (disposition === SignalDisposition.IGNORE) signalIgnore |= bit
    else if (disposition === SignalDisposition.HANDLE) signalHandle |= bit
  }
  return {
    signalIgnore,
    signalHandle,
    signalMask: callerMask & CATCHABLE_SIGNALS_MASK,
    sigchldFlags,
  }
}

/** Populate an unpublished fork child's signal cells from a cut-time snapshot, with zero pending bits. */
export function initializeForkChildSignals(
  childState: ControlCells,
  snapshot: ForkSignalSnapshot,
): void {
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    const bit = signalBit(signal)
    let cell: number = SignalDisposition.DEFAULT
    if ((snapshot.signalIgnore & bit) !== 0n) cell = SignalDisposition.IGNORE
    else if ((snapshot.signalHandle & bit) !== 0n) cell = SignalDisposition.HANDLE
    if ((snapshot.signalMask & bit) !== 0n) cell |= SIGNAL_BLOCKED
    if (cell !== 0) controlStore(childState, signal, cell)
  }
}

/** Copy parent dispositions and mask into a fresh fork-child signal table with empty pending bits. */
export function copyForkChildSignals(parentState: ControlCells, childState: ControlCells): void {
  const inherited = DISPOSITION_MASK | SIGNAL_BLOCKED
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL) continue
    const cell = controlLoad(parentState, signal) & inherited
    if (cell !== 0) controlStore(childState, signal, cell)
  }
}

/** Snapshot a child's local signal cells into the 24-byte `FORK_EXEC` bitmask representation. */
export function snapshotForkExecSignals(state: ControlCells): ForkExecSignalInit {
  let mask = 0n
  let ignore = 0n
  let pending = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL) continue
    const cell = controlLoad(state, signal)
    const bit = signalBit(signal)
    if (signal !== Signal.SIGSTOP && (cell & SIGNAL_BLOCKED) !== 0) mask |= bit
    if ((cell & DISPOSITION_MASK) === SignalDisposition.IGNORE) ignore |= bit
    if ((cell & SIGNAL_PENDING) !== 0) pending |= bit
  }
  return { signalMask: mask, signalIgnore: ignore, signalPending: pending }
}

/**
 * Initialize an unpublished phase-2 `FORK_EXEC` row's signal cells inside owner turn C using the
 * shared exec transition, `claimsDefaultAction`, and `claimsStopAction` rules. Consumes unblocked
 * pending terminating and stop defaults, returning the lowest fatal and stop signals (or `0`).
 */
export function initializeForkExecSignals(
  cells: ControlCells,
  init: ForkExecSignalInit,
): { readonly fatal: number; readonly stop: number } {
  let fatal = 0
  let stop = 0
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || signal === Signal.SIGKILL) continue
    const bit = signalBit(signal)
    const disp =
      (init.signalIgnore & bit) !== 0n ? SignalDisposition.IGNORE : SignalDisposition.DEFAULT
    const blocked = signal !== Signal.SIGSTOP && (init.signalMask & bit) !== 0n ? SIGNAL_BLOCKED : 0
    const pending = (init.signalPending & bit) !== 0n ? SIGNAL_PENDING : 0
    const updated = execTransitionUpdatedCell(signal, disp | blocked | pending)
    const isFatal = claimsDefaultAction(signal, updated)
    const isStop = !isFatal && claimsStopAction(signal, updated)
    const next = isFatal || isStop ? updated & ~SIGNAL_PENDING : updated
    if (next !== 0) controlStore(cells, signal, next)
    if (isFatal && fatal === 0) fatal = signal
    if (isStop && stop === 0) stop = signal
  }
  return { fatal, stop }
}

/** No predecessor can still claim. Reset handlers and reopen every fenced disposition. */
function resetExecCell(
  state: ControlCells,
  signal: number,
  interrupt: ControlCells,
): SignalDispositionOutcome {
  const { previous, fatal, stop } = deliverCell(state, signal, (cell) =>
    (cell & DISPOSITION_MASK) === SignalDisposition.HANDLE
      ? execTransitionUpdatedCell(signal, cell)
      : cell & ~SIGNAL_CLAIM_FENCED,
  )
  if ((previous & DISPOSITION_MASK) === SignalDisposition.HANDLE)
    releaseHint(state, signal, interrupt)
  if (fatal) return SignalDispositionOutcome.FATAL
  return stop ? SignalDispositionOutcome.STOP : SignalDispositionOutcome.NONE
}

/** Publish one delivery through `deliverCell`. A blocked signal stays pending whatever its
 * disposition, as on Linux, since the disposition may change before it is unblocked; an
 * unblocked ignored one is discarded. An unblocked terminating default is published and
 * consumed by the same CAS, which authorizes the caller's claim. SIGKILL is not a cell
 * delivery: it cannot be blocked, ignored or handled, and always claims. With `fromImage` the
 * same CAS refuses a cell an exec seal has fenced (`requestSelfSignal`). */
export function publishSignal(
  state: ControlCells,
  signal: number,
  protectedInit = false,
  fromImage = false,
): PublishedSignalAction {
  checkedSignalNumber(signal)
  if (signal === Signal.SIGKILL) return protectedInit ? SignalAction.IGNORE : SignalAction.DEFAULT
  if (signal === Signal.SIGSTOP) return protectedInit ? SignalAction.IGNORE : SignalAction.STOP
  const { previous, fatal, stop } = deliverCell(
    state,
    signal,
    (cell) => {
      const disposition = cell & DISPOSITION_MASK
      if (disposition > SignalDisposition.HANDLE)
        throw new ProcessError(ProcessErrno.INVAL, "invalid shared signal disposition")
      if (fromImage && (cell & SIGNAL_CLAIM_FENCED) !== 0) return cell
      if (protectedInit && disposition === SignalDisposition.DEFAULT && signal !== Signal.SIGCHLD) {
        return cell
      }
      if (!(cell & SIGNAL_BLOCKED) && !keepsPending(signal, disposition)) return cell
      return cell | SIGNAL_PENDING
    },
    protectedInit,
  )
  if (previous & SIGNAL_SEALED) return SignalAction.SEALED
  if (fromImage && (previous & SIGNAL_CLAIM_FENCED) !== 0) return SignalAction.FENCED
  if (fatal) return SignalAction.DEFAULT
  if (stop) return SignalAction.STOP
  const disposition = previous & DISPOSITION_MASK
  if (protectedInit && disposition === SignalDisposition.DEFAULT && signal !== Signal.SIGCHLD) {
    return SignalAction.IGNORE
  }
  if (previous & SIGNAL_BLOCKED) return SignalAction.BLOCKED
  return disposition === SignalDisposition.HANDLE ? SignalAction.HANDLED : SignalAction.IGNORE
}
/** Whether a cell keeps a signal pending for the owner to hold its siginfo: blocked or handled. */
function keepsQueued(cell: number): boolean {
  return (cell & SIGNAL_BLOCKED) !== 0 || (cell & DISPOSITION_MASK) === SignalDisposition.HANDLE
}
/**
 * Publish one POSIX timer expiry through `deliverCell`. `BLOCKED` or `HANDLED` sets
 * `SIGNAL_QUEUED_PENDING`, and the owner's store adds the timer's record. An unblocked default
 * takes its action in the same CAS without ever being queued, and an unblocked ignored signal is
 * discarded.
 */
export function publishTimerPendingBit(
  state: ControlCells,
  signal: number,
  interrupt?: ControlCells,
): PublishedSignalAction {
  checkedSignalNumber(signal)
  if (signal === Signal.SIGKILL) return SignalAction.DEFAULT
  if (signal === Signal.SIGSTOP) return SignalAction.STOP
  const { previous, next, fatal, stop } = deliverCell(state, signal, (cell) => {
    const disposition = cell & DISPOSITION_MASK
    if (disposition > SignalDisposition.HANDLE)
      throw new ProcessError(ProcessErrno.INVAL, "invalid shared signal disposition")
    if (keepsQueued(cell)) return cell | SIGNAL_QUEUED_PENDING
    return keepsPending(signal, disposition) ? cell | SIGNAL_PENDING : cell
  })
  if (previous & SIGNAL_SEALED) return SignalAction.SEALED
  if (fatal) return SignalAction.DEFAULT
  if (stop) return SignalAction.STOP
  if (previous & SIGNAL_BLOCKED) return SignalAction.BLOCKED
  if (!keepsPending(signal, previous & DISPOSITION_MASK)) return SignalAction.IGNORE
  if (isDeliverableCell(next) && interrupt) armSignalHint(interrupt, signal)
  return SignalAction.HANDLED
}
/** What `publishQueuedValue` did to one signal cell. */
export const QueuedValueAction = objectFreeze({
  /** Queued for an unblocked handler: the owner keeps the value and wakes the image. */
  HANDLED: "handled",
  /** Queued while blocked: the owner keeps the value until a claim, wait or discard. */
  BLOCKED: "blocked",
  /** Already pending in that set, which keeps its first delivery and drops this one. */
  PENDING: "pending",
  /** Not kept pending (sealed, ignored or a default action): deliver it as `kill` does. */
  REFUSED: "refused",
} as const)
export type QueuedValueAction = (typeof QueuedValueAction)[keyof typeof QueuedValueAction]
/**
 * Publish a signal sent with siginfo as `SIGNAL_QUEUED_PENDING`, only where the cell keeps it
 * pending without a terminal claim: blocked, or handled. The owner's store has checked that the set
 * it joins does not hold the signal yet, and adds the record on `BLOCKED` or `HANDLED`. The caller
 * excludes uncatchable and job-control signals and protected init's default-ignored ones.
 */
export function publishQueuedValue(
  state: ControlCells,
  signal: number,
  forMain: boolean,
  interrupt?: ControlCells,
): QueuedValueAction {
  checkedSignalNumber(signal)
  const { previous } = updateCell(state, signal, (cell) =>
    keepsQueued(cell) && !mergesWithStandard(cell, forMain) ? cell | SIGNAL_QUEUED_PENDING : cell,
  )
  if (previous & SIGNAL_SEALED) return QueuedValueAction.REFUSED
  if (mergesWithStandard(previous, forMain)) return QueuedValueAction.PENDING
  if (!keepsQueued(previous)) return QueuedValueAction.REFUSED
  if (previous & SIGNAL_BLOCKED) return QueuedValueAction.BLOCKED
  if (interrupt) armSignalHint(interrupt, signal)
  return QueuedValueAction.HANDLED
}
/**
 * Whether a sent signal merges into the cell's standard delivery. That one is the process's, so a
 * signal for the main thread alone stands beside it. Main's own `raise` sets the same bit, but only
 * while it leaves the signal unblocked, so there the two cannot be told apart and merge.
 */
function mergesWithStandard(cell: number, forMain: boolean): boolean {
  return (cell & SIGNAL_PENDING) !== 0 && !(forMain && (cell & SIGNAL_BLOCKED) !== 0)
}
/**
 * Keep a queued signal pending as a standard one, for an exec that drops its siginfo. One that the
 * exec seal's mask unblocked and the process ignores is discarded.
 */
export function demoteQueuedPending(state: ControlCells, signal: number): void {
  updateCell(state, signal, (cell) =>
    cell & SIGNAL_BLOCKED || keepsPending(signal, cell & DISPOSITION_MASK)
      ? cell | SIGNAL_PENDING
      : cell,
  )
}
/** Clear before dispatch: removing a once handler must not reinterpret its delivered pending bit.
 * Keep the wake hint armed while another authoritative pending bit remains, including for WASI
 * waits that observe the interrupt word rather than the entire signal-state table. */
export function takeSignal(state: ControlCells, interrupt?: ControlCells): number {
  return takeSignalWithInfo(state, interrupt).signal
}
/** Where to finish a claim: in the cell, or on the owner when a queued delivery may take priority. */
export const PendingSource = objectFreeze({ STANDARD: "standard", QUEUED: "queued" } as const)
export type PendingSource = (typeof PendingSource)[keyof typeof PendingSource]
export interface ClaimedSignal {
  readonly signal: number
  readonly source: PendingSource
  readonly sigchldInfoWord: bigint
}
/**
 * Atomically dequeue the lowest deliverable handled signal and, for `SIGCHLD`, capture
 * `PROCESS_SIGCHLD_INFO` strictly after observing `SIGNAL_PENDING == 1` and strictly before
 * clearing `SIGNAL_PENDING` (guaranteeing tear-free immutability under ProcessOwner single-writer).
 * A managed main image defers a collision to the owner. Only the owner knows whether a
 * queued record belongs to the main thread and must precede the standard delivery.
 */
export function takeSignalWithInfo(
  state: ControlCells,
  interrupt?: ControlCells,
  sigchldInfo?: BigInt64Array,
  resolveOnOwner = false,
): ClaimedSignal {
  // Guests poll this between work steps. With no hint to clear and nothing pending, the full
  // path below changes nothing, so answer it with one unchecked pass over the cells.
  if ((!interrupt || controlLoad(interrupt, 0) === 0) && !mayHoldPendingSignal(state)) {
    return { signal: 0, source: PendingSource.STANDARD, sigchldInfoWord: 0n }
  }
  const taken = takePendingSignalWithInfo(state, sigchldInfo, resolveOnOwner)
  if (interrupt && !retireSignalHint(state, interrupt)) rearmPendingSignal(state, interrupt)
  return taken
}
/** A handled delivery the image dequeues: pending (standard or queued) and not blocked. */
const DELIVERABLE_STATE_MASK =
  DISPOSITION_MASK | SIGNAL_BLOCKED | SIGNAL_SEALED | SIGNAL_CLAIM_FENCED | SIGNAL_CONFIRM_FENCED
const WAITABLE_EXCLUDED_MASK = SIGNAL_SEALED | SIGNAL_CLAIM_FENCED | SIGNAL_CONFIRM_FENCED
const TAGGED_DELIVERABLE_STATE_MASK = BigInt(DELIVERABLE_STATE_MASK)
const TAGGED_HANDLE = BigInt(SignalDisposition.HANDLE)
const TAGGED_ANY_PENDING = BigInt(SIGNAL_ANY_PENDING)
export function isDeliverableCell(cell: number): boolean {
  return (
    (cell & DELIVERABLE_STATE_MASK) === SignalDisposition.HANDLE &&
    (cell & SIGNAL_ANY_PENDING) !== 0
  )
}
/** A queued pending signal `sigtimedwait` can claim regardless of blocked state or disposition. */
export function isWaitableQueuedCell(cell: number): boolean {
  return (cell & WAITABLE_EXCLUDED_MASK) === 0 && (cell & SIGNAL_QUEUED_PENDING) !== 0
}
/** Whether one signal state cell holds a waitable pending signal (standard or queued). */
export function isWaitablePendingCell(cell: number): boolean {
  return (cell & WAITABLE_EXCLUDED_MASK) === 0 && (cell & SIGNAL_ANY_PENDING) !== 0
}
/** Bitmask of catchable pending signals (standard or queued) eligible for `signalfd` / `sigtimedwait`. */
export function waitablePendingSignalBits(state: ControlCells): bigint {
  let bits = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    const cell = controlLoad(state, signal)
    if (isWaitablePendingCell(cell)) {
      bits |= signalBit(signal)
    }
  }
  return bits
}
/** A process's waitable pending signals by where their siginfo lives (`pendingDeliveries`). */
export interface PendingDeliveries {
  /** Catchable signals with a standard pending delivery, whose siginfo the cell implies. */
  readonly standard: bigint
  /** Catchable signals whose only pending delivery is queued with the process owner. */
  readonly queued: bigint
}
/**
 * The process's waitable pending signals, blocked or not and whatever their disposition: what
 * any of its threads may take, before the owner sets aside a `thread_kill` to the main image.
 */
export function pendingDeliveries(state: ControlCells): PendingDeliveries {
  let standard = 0n
  let queued = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    const cell = controlLoad(state, signal)
    if (!isWaitablePendingCell(cell)) continue
    if ((cell & SIGNAL_PENDING) !== 0) standard |= signalBit(signal)
    else queued |= signalBit(signal)
  }
  return { standard, queued }
}
/** The checked scans' predicate, without per-cell validity and identity decoding. Loads are
 * full-width atomics like every writer's CAS. Validity is checked again after the pass, so a
 * collection during it fails as the checked read would instead of reading as "none". */
export function mayHoldPendingSignal(state: ControlCells): boolean {
  if (isInstance(state, TaggedCells)) return mayHoldTaggedPendingSignal(state)
  for (let signal = 1; signal <= 64; signal++)
    if (isDeliverableCell(atomicsLoad(state, signal))) return true
  return false
}
function mayHoldTaggedPendingSignal(state: TaggedCells): boolean {
  state.check()
  const empty = packedControl(state.id, 0)
  for (let signal = 1; signal <= 64; signal++) {
    const word = state.peek(signal)
    if (word === empty) continue
    if (
      (word & TAGGED_DELIVERABLE_STATE_MASK) === TAGGED_HANDLE &&
      (word & TAGGED_ANY_PENDING) !== 0n
    )
      return true
  }
  state.check()
  return false
}
function deliverable(state: ControlCells, signal: number): boolean {
  return isDeliverableCell(controlLoad(state, signal))
}
/** Exact set for comparing two attempts to dispatch an unclaimed delivery. */
export function deliverableSignalSet(state: ControlCells): bigint {
  let set = 0n
  for (let signal = 1; signal <= 64; signal++)
    if (deliverable(state, signal)) set |= signalBit(signal)
  return set
}
function rearmPendingSignal(state: ControlCells, interrupt: ControlCells): void {
  const signal = lowestDeliverable(state)
  if (signal !== NO_SIGNAL) armSignalHint(interrupt, signal)
}
/** The lowest deliverable handled signal, or `NO_SIGNAL`. */
function lowestDeliverable(state: ControlCells): number {
  for (let signal = 1; signal <= 64; signal++) if (deliverable(state, signal)) return signal
  return NO_SIGNAL
}
function takePendingSignalWithInfo(
  state: ControlCells,
  sigchldInfo: BigInt64Array | undefined,
  resolveOnOwner: boolean,
): ClaimedSignal {
  for (let signal = 1; signal <= 64; signal++) {
    if (signal === Signal.SIGKILL || !signalCell(signal)) continue
    // The outer handler scan retires its own hint.
    const claimed = takePendingSignalAt(
      state,
      signal,
      undefined,
      sigchldInfo,
      false,
      resolveOnOwner,
    )
    if (claimed !== undefined) return claimed
  }
  return { signal: 0, source: PendingSource.STANDARD, sigchldInfoWord: 0n }
}

/**
 * Take one eligible signal. A managed main claim leaves both bits intact for the owner
 * when they collide. Shared-only claims take the standard bit before queued records.
 */
export function takePendingSignalAt(
  state: ControlCells,
  signal: number,
  interrupt: ControlCells | undefined,
  sigchldInfo: BigInt64Array | undefined,
  allowBlocked: boolean,
  resolveOnOwner = false,
): ClaimedSignal | undefined {
  for (;;) {
    const previous = controlLoad(state, signal)
    const eligible = allowBlocked ? isWaitablePendingCell(previous) : isDeliverableCell(previous)
    if (!eligible) return undefined
    if (!(previous & SIGNAL_PENDING) || (resolveOnOwner && previous & SIGNAL_QUEUED_PENDING))
      return { signal, source: PendingSource.QUEUED, sigchldInfoWord: 0n }
    // The owner cannot replace the child's status between this load and a successful CAS.
    const infoWord = signal === Signal.SIGCHLD && sigchldInfo ? atomicsLoad(sigchldInfo, 0) : 0n
    if (controlCas(state, signal, previous, previous & ~SIGNAL_PENDING) !== previous) continue
    if (interrupt) releaseHint(state, signal, interrupt)
    return { signal, source: PendingSource.STANDARD, sigchldInfoWord: infoWord }
  }
}

/**
 * Atomically dequeue the lowest pending catchable signal in `waitMask` regardless of blocked state
 * or disposition (POSIX `sigtimedwait` / `sigwaitinfo`). Captures `PROCESS_SIGCHLD_INFO` strictly
 * before clearing `SIGNAL_PENDING` for `SIGCHLD`, and leaves `SIGNAL_QUEUED_PENDING` for the owner's
 * serialized `claimQueuedSignal` path.
 */
export function takeMaskedPendingSignalWithInfo(
  state: ControlCells,
  waitMask: bigint,
  interrupt?: ControlCells,
  sigchldInfo?: BigInt64Array,
  resolveOnOwner = false,
): ClaimedSignal {
  const masked = waitMask & CATCHABLE_SIGNALS_MASK
  if (masked === 0n) return { signal: 0, source: PendingSource.STANDARD, sigchldInfoWord: 0n }
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    if ((masked & signalBit(signal)) === 0n) continue
    const claimed = takePendingSignalAt(state, signal, interrupt, sigchldInfo, true, resolveOnOwner)
    if (claimed !== undefined) return claimed
  }
  return { signal: 0, source: PendingSource.STANDARD, sigchldInfoWord: 0n }
}

export interface SignalTransport {
  readonly signalState: ControlCells
  readonly interrupt: ControlCells
  readonly requestedSignal: ControlCells
  readonly outcome: OutcomeWord
  /** Optional per-lane non-recycled park word (e.g. `NET_WORD_PARK`) woken on signal delivery. */
  readonly park?: Int32Array
  /** Per-row job-stop word (0 = running; else `(sig & 0x7f) | (token << 7)`). */
  readonly jobStop?: ControlCells
  /** Per-row job-stop quiescence ack (0 = running; token = parked; -1 = native futex). */
  readonly jobStopAck?: ControlCells
  /** Optional 1-word tear-free `PROCESS_SIGCHLD_INFO` view (directory-backed processes). */
  readonly sigchldInfo?: BigInt64Array
  /** The row's process arbiter (`proc/arbiter.ts`); directory-backed processes only. */
  readonly arbiter?: ControlCells
  /**
   * A shared secondary thread's signal hint (`ParkLaneWord.THREAD_SIGNAL`): nonzero while the
   * process owner holds a caught signal for this thread that its mask does not block. Only that
   * thread's own transport carries it.
   */
  readonly threadSignal?: ControlCells
}

/** Advance and wake a per-lane Int32 park word (no-op if undefined). */
export function wakeParkWord(park: Int32Array | undefined): void {
  if (!park) return
  atomicsAdd(park, 0, 1)
  atomicsNotify(park, 0)
}

/**
 * Per-image signal view splitting physical cancellation and shared wake words from local
 * signal readiness and child-mode terminal landing triggers.
 */
export interface SignalView {
  readonly physicalOutcome: OutcomeWord
  readonly physicalInterrupt: ControlCells
  signals: SignalTransport
  spawnDiagnostic: string
  onTerminalSignal?: (signal: number) => number
}

/** Byte size of the naturally aligned worker-private non-shared child `SignalTransport`. */
export const LOCAL_SIGNAL_TRANSPORT_BYTES = 276

/**
 * Allocate a worker-private 276-byte non-shared `SignalTransport` for Phase 1 fork child mode:
 * `outcome` at `0..7`, `signalState` at `8..267`, `interrupt` at `268..271`, `requestedSignal` at
 * `272..275`. Consumes zero SharedArrayBuffer quota or Safari reservation budget.
 */
export function createLocalSignalTransport(): SignalTransport {
  const buffer = new ArrayBufferConstructor(LOCAL_SIGNAL_TRANSPORT_BYTES)
  return {
    outcome: new BigInt64ArrayConstructor(buffer, 0, 1),
    signalState: new Int32ArrayConstructor(buffer, 8, SIGNAL_STATE_WORDS),
    interrupt: new Int32ArrayConstructor(buffer, 268, 1),
    requestedSignal: new Int32ArrayConstructor(buffer, 272, 1),
  }
}
export interface SignalRequestResult {
  readonly action: Exclude<SignalAction, typeof SignalAction.SEALED>
  readonly outcome: ProcessExit | null
}
// Preserve KILL across writers, including publication racing an already consumed wake hint.
function publishWord(word: ControlCells, signal: number): number {
  for (;;) {
    const previous = controlLoad(word, 0)
    if (previous === Signal.SIGKILL) return previous
    const next = previous < NO_SIGNAL && signal !== Signal.SIGKILL ? REPUBLISHED : signal
    if (controlCas(word, 0, previous, next) === previous) return signal
  }
}
function publishWake(transport: SignalTransport, signal: number, localSignal = false): void {
  let delivered = publishWord(transport.requestedSignal, signal)
  if (controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL) delivered = Signal.SIGKILL
  delivered = publishWord(transport.interrupt, delivered)
  if (controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL) delivered = Signal.SIGKILL
  if (delivered === Signal.SIGKILL) {
    claimOutcome(
      transport.outcome,
      { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL },
      undefined,
      undefined,
      localSignal,
    )
    publishWord(transport.requestedSignal, Signal.SIGKILL)
    publishWord(transport.interrupt, Signal.SIGKILL)
  }
  if (transport.jobStop) notifyIfShared(transport.jobStop)
  notifyIfShared(transport.interrupt)
  wakeParkWord(transport.park)
}
function notifyIfShared(cell: ControlCells): void {
  const buffer = isInstance(cell, TaggedCells) ? cell.buffer : typedArrayBuffer(cell)
  if (isSharedArrayBuffer(buffer)) controlNotify(cell, 0)
}
function reconcileHandledWake(transport: SignalTransport, signal: number): void {
  if (deliverable(transport.signalState, signal)) return
  // Registration can discard the pending bit before this publisher reaches its wake.
  // Clear only our hint, then preserve re-registration and any terminal publication.
  releaseHint(transport.signalState, signal, transport.interrupt)
  const winner = readOutcome(transport.outcome)
  if (winner?.kind === ProcessExitKind.SIGNALED) publishWake(transport, winner.code)
}
/** One authoritative delivery, usable before supervisor activation. No callbacks or teardown.
 * Publish all job members before observing outcomes to avoid reentrant sibling exits/spawns.
 */
export function requestSignal(
  transport: SignalTransport,
  signal: number,
  localSignal = false,
  protectedInit = false,
): SignalRequestResult {
  return deliverRequest(transport, signal, localSignal, protectedInit, false)
}

/**
 * `requestSignal` for a signal an image sends itself from its own Worker. Once an exec is sealed
 * the cells belong to the new image, with its caller's mask, while the old main image can still
 * run. Its signal is then refused (`FENCED`): Linux ends that thread and drops what is pending on
 * it alone. The CAS that publishes the signal makes the check, so a seal comes before it or after.
 */
export function requestSelfSignal(
  transport: SignalTransport,
  signal: number,
  localSignal = false,
  protectedInit = false,
): SignalRequestResult {
  return deliverRequest(transport, signal, localSignal, protectedInit, true)
}

function deliverRequest(
  transport: SignalTransport,
  signal: number,
  localSignal: boolean,
  protectedInit: boolean,
  fromImage: boolean,
): SignalRequestResult {
  checkedSignalNumber(signal)
  const settled = readOutcome(transport.outcome)
  if (settled) {
    if (settled.kind === ProcessExitKind.SIGNALED && settled.code === Signal.SIGKILL)
      publishWake(transport, Signal.SIGKILL, localSignal)
    return { action: SignalAction.SETTLED, outcome: settled }
  }
  if (!protectedInit && controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL) {
    signal = Signal.SIGKILL
  }
  if (isJobControlSignal(signal))
    throw new ProcessError(ProcessErrno.NOTSUP, "job control signals require a process owner")
  const action = publishSignal(transport.signalState, signal, protectedInit, fromImage)
  if (action === SignalAction.SEALED)
    return { action: SignalAction.SETTLED, outcome: readOutcome(transport.outcome) }
  if (action === SignalAction.IGNORE || action === SignalAction.FENCED)
    return { action, outcome: readOutcome(transport.outcome) }
  // A blocked signal stays pending without setting `interrupt` or claiming an outcome,
  // but wakes `park` so a caller blocked in `sigtimedwait` observes it immediately.
  if (action === SignalAction.BLOCKED) {
    wakeParkWord(transport.park)
    return { action, outcome: readOutcome(transport.outcome) }
  }
  if (action === SignalAction.DEFAULT) {
    const outcome = claimOutcome(
      transport.outcome,
      { kind: ProcessExitKind.SIGNALED, code: signal },
      undefined,
      undefined,
      localSignal,
    )
    if (outcome.kind !== ProcessExitKind.SIGNALED || outcome.code !== signal)
      return { action: SignalAction.SETTLED, outcome }
  }
  publishWake(transport, signal, localSignal)
  if (action === SignalAction.HANDLED) reconcileHandledWake(transport, signal)
  return { action, outcome: readOutcome(transport.outcome) }
}

/**
 * Whether the whole process is being killed: a `SIGKILL` request or a signal's outcome. Every
 * thread of the process observes it, unlike a catchable signal, which one thread takes.
 */
export function processKillPending(transport: SignalTransport): boolean {
  return (
    controlLoad(transport.requestedSignal, 0) === Signal.SIGKILL ||
    readOutcome(transport.outcome)?.kind === ProcessExitKind.SIGNALED
  )
}

/** Nonconsuming readiness: interrupt is only a wake hint and may outlive a delivery. */
export function signalPending(transport: SignalTransport): boolean {
  if (processKillPending(transport)) return true
  // Waits ask on every call and almost always find nothing, which one unchecked pass can tell.
  if (!mayHoldPendingSignal(transport.signalState)) return false
  for (let signal = 1; signal <= 64; signal++)
    if (deliverable(transport.signalState, signal)) return true
  return false
}

/**
 * The lowest caught, unblocked signal the process owner holds for this secondary thread, or
 * `NO_THREAD_SIGNAL`. The owner alone writes the hint; the thread only reads it.
 */
export function threadSignalHint(transport: SignalTransport): number {
  return transport.threadSignal ? controlLoad(transport.threadSignal, 0) : NO_THREAD_SIGNAL
}

/** Whether the process owner holds a caught, unblocked signal for this secondary thread. */
export function threadSignalPending(transport: SignalTransport): boolean {
  return threadSignalHint(transport) !== NO_THREAD_SIGNAL
}

/** The secondary's hinted signal as a one-signal set, or the empty set. */
export function threadSignalSet(transport: SignalTransport): bigint {
  const hint = threadSignalHint(transport)
  return hint === NO_THREAD_SIGNAL ? 0n : signalBit(hint)
}

/**
 * Which pending signals an image observes, fixed when its front-end and transports are built.
 * Only a process's main image claims from the process's cells.
 */
export const SignalClaim = objectFreeze({
  /** The process's main image: a pending catchable signal interrupts its waits with `EINTR`. */
  MAIN: "main",
  /**
   * A shared secondary thread, which never claims from the process's cells: process-wide work
   * (a kill, a stop and its continue, an exec's quiesce) and the signals its owner holds for it
   * (`threadSignalPending`: sent to it, or the process's routed to it) end or park its waits.
   */
  PROCESS_WIDE: "process-wide",
  /** A separate-memory member cannot publish handlers in the leader's libc table either. */
  MEMBER: "member",
} as const)
export type SignalClaim = (typeof SignalClaim)[keyof typeof SignalClaim]

/** The signals whose handlers `claim`'s image can run now. */
export function claimedSignalSet(claim: SignalClaim, transport: SignalTransport): bigint {
  if (claim === SignalClaim.MAIN) return deliverableSignalSet(transport.signalState)
  return threadSignalSet(transport)
}
/** Whether one of them asks the program to end. */
export function endRequestPending(claim: SignalClaim, transport: SignalTransport): boolean {
  return (claimedSignalSet(claim, transport) & END_REQUESTS) !== 0n
}

/** Whether `claim`'s image has pending work that interrupts a wait: `signalPending` for the main image. */
export function claimedSignalPending(claim: SignalClaim, transport: SignalTransport): boolean {
  if (claim === SignalClaim.MAIN) return signalPending(transport)
  return processKillPending(transport) || threadSignalPending(transport)
}
