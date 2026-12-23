import { allocateSharedControl } from "../memory/control.ts"
import {
  atomicsLoad,
  BigIntConstructor,
  isInstance,
  isSharedArrayBuffer,
  isInt32Array,
  Int32ArrayConstructor,
  objectFreeze,
  typedArrayBuffer,
  typedArrayLength,
} from "./intrinsics.ts"
import {
  type ControlCells,
  TaggedCells,
  controlLoad,
  packedControl,
  controlCas,
  controlCasCommitted,
} from "../core/control/cells.ts"
import { SIGNAL_STATE_WORDS } from "./directory/admission.ts"

import { ProcessErrno, ProcessError, Signal, checkedSignal } from "./types.ts"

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

/** Every signal a handler or mask can take: all but `SIGKILL`, `SIGSTOP` and the unowned cells. */
export const CATCHABLE_SIGNALS_MASK: bigint = (() => {
  let mask = 0n
  for (let signal = 1; signal <= 64; signal++) {
    if (!signalCell(signal) || !isCatchableSignal(signal)) continue
    mask |= signalBit(signal)
  }
  return mask
})()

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
/** Whether one signal state cell holds a waitable pending signal (standard or queued). */
export function isWaitablePendingCell(cell: number): boolean {
  return (cell & WAITABLE_EXCLUDED_MASK) === 0 && (cell & SIGNAL_ANY_PENDING) !== 0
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
