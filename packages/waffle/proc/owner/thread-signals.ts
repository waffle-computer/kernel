import { NO_THREAD_SIGNAL } from "../../core/control/park-lane.js"
import { type ControlCells, controlLoad, controlStore } from "../control.js"
import { directoryState, type DirectoryHandle } from "../directory.js"
import { objectFreeze } from "../intrinsics.ts"
import {
  CATCHABLE_SIGNALS_MASK,
  defaultSignalTerminates,
  pendingSignalBits,
  SIGNAL_SEALED,
  signalBit,
  SignalDisposition,
  SignalMaskHow,
  signalDisposition,
  signalMask,
  stopsByDefault,
} from "../signals.js"
import { ProcessErrno, ProcessError } from "../types.js"

/**
 * A shared secondary thread's signals, kept only by the process owner. The owner's `pending` set
 * is the one record of the signals directed at the thread; the park-lane hint only tells the
 * thread to claim one. Every change to the set, the mask or a disposition rewrites the hint in
 * the same owner turn (`publishThreadHint`).
 */
export interface ThreadSignals {
  /** The thread's own mask: its creator's at admission, then changed by its own `signal_mask`. */
  mask: bigint
  /** Signals directed at this thread (`thread_kill`) and not yet claimed or discarded. */
  pending: bigint
  /** The thread's `ParkLaneWord.THREAD_SIGNAL` cell, dropped when the image retires. */
  hint?: Int32Array
}

/** The signal record a new secondary starts with, or none for a member's thread. */
export function createThreadSignals(
  mask: bigint | undefined,
  hint: Int32Array | undefined,
): ThreadSignals | undefined {
  if (mask === undefined) return undefined
  return hint ? { mask, pending: 0n, hint } : { mask, pending: 0n }
}

/** An image as `creatorSignalMask` reads it. */
export interface SignalMaskCreator {
  readonly key: number
  /** The epoch's main image key: a main image is its own holder. */
  readonly holder: number
  readonly handle: DirectoryHandle
  readonly threadSignals?: ThreadSignals
}

/**
 * The mask a thread created by `creator` starts with: a shared secondary's own mask, or the
 * process mask when a process row's main image creates it. Own-memory members, and every thread
 * they create, have no mask of their own, so their threads get none.
 */
export function creatorSignalMask(creator: SignalMaskCreator): bigint | undefined {
  if (creator.threadSignals) return creator.threadSignals.mask
  if (creator.key !== creator.holder) return undefined
  const row = directoryState(creator.handle)
  return row.processKind === "thread" ? undefined : signalMask(row.signals.signalState)
}

/** `previous` changed as sigprocmask's `how` asks. SIGKILL, SIGSTOP and unknown bits never stay. */
export function changedMask(previous: bigint, how: number, set: bigint): bigint {
  if (how === SignalMaskHow.BLOCK) return (previous | set) & CATCHABLE_SIGNALS_MASK
  if (how === SignalMaskHow.UNBLOCK) return previous & ~set
  if (how === SignalMaskHow.SETMASK) return set & CATCHABLE_SIGNALS_MASK
  throw new ProcessError(ProcessErrno.INVAL, "invalid signal mask operation")
}

/** The signal a set's lowest bit names, or 0 for the empty set. */
function lowestSignal(set: bigint): number {
  if (set === 0n) return 0
  let signal = 1
  while ((set & signalBit(signal)) === 0n) signal++
  return signal
}

/** What delivering a thread's signal does under the process's current disposition. */
const ThreadSignalFate = objectFreeze({
  /** A handler runs on the thread: the signal stays pending until the thread claims it. */
  CAUGHT: 0,
  /** Ignored, a default that ignores or continues, or a protected init's default: removed. */
  DISCARD: 1,
  /** A terminating default: removed, and the process ends by the signal. */
  TERMINATE: 2,
  /** A stopping default: removed, and the process stops. */
  STOP: 3,
} as const)
type ThreadSignalFate = (typeof ThreadSignalFate)[keyof typeof ThreadSignalFate]

/** The fate of delivering `signal` under the process's cells. An exec's sealed cell discards. */
function fateOf(cells: ControlCells, signal: number, protectedInit: boolean): ThreadSignalFate {
  if ((controlLoad(cells, signal) & SIGNAL_SEALED) !== 0) return ThreadSignalFate.DISCARD
  const disposition = signalDisposition(cells, signal)
  if (disposition === SignalDisposition.HANDLE) return ThreadSignalFate.CAUGHT
  if (disposition === SignalDisposition.IGNORE || protectedInit) return ThreadSignalFate.DISCARD
  if (defaultSignalTerminates(signal)) return ThreadSignalFate.TERMINATE
  return stopsByDefault(signal) ? ThreadSignalFate.STOP : ThreadSignalFate.DISCARD
}

/**
 * Linux's `sig_ignored` at send: a signal the target's mask leaves unblocked and whose delivery
 * would discard it is dropped before it is ever pending. A blocked signal is never ignored,
 * because the disposition may change before the thread unblocks it.
 */
export function ignoredAtSend(
  record: ThreadSignals,
  cells: ControlCells,
  signal: number,
  protectedInit: boolean,
): boolean {
  if ((record.mask & signalBit(signal)) !== 0n) return false
  return fateOf(cells, signal, protectedInit) === ThreadSignalFate.DISCARD
}

/** The caught signals in `set` under the process's current dispositions. */
function caughtSignals(set: bigint, cells: ControlCells): bigint {
  let caught = 0n
  for (let rest = set; rest !== 0n;) {
    const signal = lowestSignal(rest)
    const bit = signalBit(signal)
    rest &= ~bit
    if (fateOf(cells, signal, false) === ThreadSignalFate.CAUGHT) caught |= bit
  }
  return caught
}

/**
 * Rewrite the hint from the set, the mask and the dispositions: the lowest pending, unblocked,
 * caught signal, or `NO_THREAD_SIGNAL`. Returns whether it went from clear to set, the one change
 * that must wake the thread.
 */
export function publishThreadHint(record: ThreadSignals, cells: ControlCells): boolean {
  const hint = record.hint
  if (!hint) return false
  const next = lowestSignal(caughtSignals(record.pending & ~record.mask, cells))
  const previous = controlLoad(hint, 0)
  if (previous !== next) controlStore(hint, 0, next)
  return previous === NO_THREAD_SIGNAL && next !== NO_THREAD_SIGNAL
}

/** The process-wide default actions a delivery left for the owner to run. */
export interface ThreadDelivery {
  /** The lowest terminating default delivered, or 0. */
  readonly fatal: number
  /** The lowest stopping default delivered, or 0. */
  readonly stop: number
  /** The hint went from clear to set: the caller wakes the thread. */
  readonly armed: boolean
}

/**
 * Deliver every pending signal the thread's mask leaves unblocked, by the process's current
 * dispositions: a caught one stays for the thread to claim, every other one leaves the set, and a
 * terminating or stopping default is returned for the caller to run process-wide. This is
 * Linux's `complete_signal` for fatal signals and `do_signal_stop` for stops: the owner runs them
 * itself because the thread need not run for them. Rewrites the hint.
 */
export function deliverThreadSignals(
  record: ThreadSignals,
  cells: ControlCells,
  protectedInit: boolean,
): ThreadDelivery {
  let fatal = 0
  let stop = 0
  for (let rest = record.pending & ~record.mask; rest !== 0n;) {
    const signal = lowestSignal(rest)
    const bit = signalBit(signal)
    rest &= ~bit
    const fate = fateOf(cells, signal, protectedInit)
    if (fate === ThreadSignalFate.CAUGHT) continue
    record.pending &= ~bit
    if (fate === ThreadSignalFate.TERMINATE) fatal ||= signal
    if (fate === ThreadSignalFate.STOP) stop ||= signal
  }
  return { fatal, stop, armed: publishThreadHint(record, cells) }
}

/**
 * The process changed `signal`'s disposition. An ignoring disposition removes it from the set,
 * blocked or not, as Linux's `do_sigaction` flushes it; any other change delivers a pending,
 * unblocked instance by `deliverThreadSignals`.
 */
export function sweepThreadDisposition(
  record: ThreadSignals,
  cells: ControlCells,
  signal: number,
  protectedInit: boolean,
): ThreadDelivery {
  const bit = signalBit(signal)
  if ((record.pending & bit) !== 0n && discardsEvenBlocked(cells, signal)) record.pending &= ~bit
  return deliverThreadSignals(record, cells, protectedInit)
}

/** `SIG_IGN`, or `SIG_DFL` with an ignore default: Linux's `sig_handler_ignored`. */
function discardsEvenBlocked(cells: ControlCells, signal: number): boolean {
  const disposition = signalDisposition(cells, signal)
  if (disposition === SignalDisposition.IGNORE) return true
  return (
    disposition === SignalDisposition.DEFAULT &&
    !defaultSignalTerminates(signal) &&
    !stopsByDefault(signal)
  )
}

/** Remove `signals` from the thread's set (the stop and continue discards) and rewrite the hint. */
export function discardThreadSignals(
  record: ThreadSignals,
  cells: ControlCells,
  signals: readonly number[],
): void {
  for (const signal of signals) record.pending &= ~signalBit(signal)
  publishThreadHint(record, cells)
}

/**
 * `claim_signal` on a secondary: remove and return the lowest pending, unblocked, caught signal,
 * or 0. It never claims a process signal. Rewrites the hint.
 */
export function claimThreadSignal(record: ThreadSignals, cells: ControlCells): number {
  const signal = lowestSignal(caughtSignals(record.pending & ~record.mask, cells))
  if (signal !== 0) record.pending &= ~signalBit(signal)
  publishThreadHint(record, cells)
  return signal
}

/** `signal_pending` on a secondary: (the thread's set ∪ the process's pending) ∩ its mask. */
export function threadPendingSignals(record: ThreadSignals, cells: ControlCells): bigint {
  return (record.pending | pendingSignalBits(cells)) & record.mask
}

/** Whether the owner holds a caught, unblocked signal the thread has not claimed yet. */
export function hasThreadSignal(record: ThreadSignals | undefined): boolean {
  const hint = record?.hint
  return hint !== undefined && controlLoad(hint, 0) !== NO_THREAD_SIGNAL
}
