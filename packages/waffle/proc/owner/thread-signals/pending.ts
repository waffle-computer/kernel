import { NO_THREAD_SIGNAL } from "../../../core/control/park-lane.js"
import { type ControlCells, controlLoad, controlStore } from "../../control.js"
import { directoryState, type DirectoryHandle } from "../../directory.js"
import { objectFreeze } from "../../intrinsics.ts"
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
} from "../../signals.js"
import { ProcessErrno, ProcessError } from "../../types.js"
import type { ClaimedQueuedValue } from "../timer-codec.js"

/**
 * A shared secondary thread's mask and hint, kept by the process owner. Its pending signals live
 * in the owner's queued-siginfo store with the siginfo each was sent with (`ThreadSignalStore`);
 * the park-lane hint only tells the thread to claim one. Every change to the set, the mask or a
 * disposition rewrites the hint in the same owner turn (`publishThreadHint`).
 */
export interface ThreadSignals {
  /** The thread's own mask: its creator's at admission, then changed by its own `signal_mask`. */
  mask: bigint
  /** The thread's `ParkLaneWord.THREAD_SIGNAL` cell, dropped when the image retires. */
  hint?: Int32Array
}

/** The signal record a new secondary starts with, or none for a member's thread. */
export function createThreadSignals(
  mask: bigint | undefined,
  hint: Int32Array,
): ThreadSignals | undefined {
  return mask === undefined ? undefined : { mask, hint }
}

/** The owner's queued-siginfo store, the one holder of every secondary's pending signals. */
export interface ThreadSignalStore {
  threadPending(key: number): bigint
  discardThreadSignals(key: number, signals: bigint): void
  takeThreadSignal(key: number, signo: number): ClaimedQueuedValue | undefined
}

/** A secondary as a signal turn sees it: its owner key and its mask and hint. */
export interface SignalTarget {
  readonly key: number
  readonly signals: ThreadSignals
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
 * Rewrite the hint from the pending set, the mask and the dispositions: the lowest pending,
 * unblocked, caught signal, or `NO_THREAD_SIGNAL`. Waking the thread is the sender's part.
 */
function publishThreadHint(record: ThreadSignals, pending: bigint, cells: ControlCells): void {
  const hint = record.hint
  if (!hint) return
  const next = lowestSignal(caughtSignals(pending & ~record.mask, cells))
  if (controlLoad(hint, 0) !== next) controlStore(hint, 0, next)
}

/** The process-wide default actions a delivery left for the owner to run. */
export interface ThreadDelivery {
  /** The lowest terminating default delivered, or 0. */
  readonly fatal: number
  /** The lowest stopping default delivered, or 0. */
  readonly stop: number
}

/**
 * Deliver every pending signal the thread's mask leaves unblocked, by the process's current
 * dispositions: a caught one stays for the thread to claim, every other one leaves the set, and a
 * terminating or stopping default is returned for the caller to run process-wide. This is
 * Linux's `complete_signal` for fatal signals and `do_signal_stop` for stops: the owner runs them
 * itself because the thread need not run for them. Rewrites the hint.
 */
export function deliverThreadSignals(
  store: ThreadSignalStore,
  thread: SignalTarget,
  cells: ControlCells,
  protectedInit: boolean,
): ThreadDelivery {
  const pending = store.threadPending(thread.key)
  let delivered = 0n
  let fatal = 0
  let stop = 0
  for (let rest = pending & ~thread.signals.mask; rest !== 0n;) {
    const signal = lowestSignal(rest)
    const bit = signalBit(signal)
    rest &= ~bit
    const fate = fateOf(cells, signal, protectedInit)
    if (fate === ThreadSignalFate.CAUGHT) continue
    delivered |= bit
    if (fate === ThreadSignalFate.TERMINATE) fatal ||= signal
    if (fate === ThreadSignalFate.STOP) stop ||= signal
  }
  if (delivered !== 0n) store.discardThreadSignals(thread.key, delivered)
  publishThreadHint(thread.signals, pending & ~delivered, cells)
  return { fatal, stop }
}

/**
 * Whether `signal` is in the thread's set and its mask leaves it unblocked. After a delivery that
 * means caught: the thread has a handler to run for it.
 */
export function deliverableThreadSignal(
  store: ThreadSignalStore,
  thread: SignalTarget,
  signal: number,
): boolean {
  return (store.threadPending(thread.key) & ~thread.signals.mask & signalBit(signal)) !== 0n
}

/**
 * The process changed `signal`'s disposition. An ignoring disposition removes it from the set,
 * blocked or not, as Linux's `do_sigaction` flushes it; any other change delivers a pending,
 * unblocked instance by `deliverThreadSignals`. It wakes no thread: every delivery already took
 * the unblocked signals no handler catches, so a disposition change never makes one deliverable.
 */
export function sweepThreadDisposition(
  store: ThreadSignalStore,
  thread: SignalTarget,
  cells: ControlCells,
  signal: number,
  protectedInit: boolean,
): ThreadDelivery {
  if (discardsEvenBlocked(cells, signal)) store.discardThreadSignals(thread.key, signalBit(signal))
  return deliverThreadSignals(store, thread, cells, protectedInit)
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
  store: ThreadSignalStore,
  thread: SignalTarget,
  cells: ControlCells,
  signals: readonly number[],
): void {
  let set = 0n
  for (const signal of signals) set |= signalBit(signal)
  store.discardThreadSignals(thread.key, set)
  publishThreadHint(thread.signals, store.threadPending(thread.key), cells)
}

/**
 * `claim_signal` on a secondary, for the signal its hint named: take `signal` from the thread's
 * set with the siginfo it was sent with if it is still pending, unblocked and caught, or nothing.
 * It never claims a process signal. Rewrites the hint.
 */
export function claimThreadSignal(
  store: ThreadSignalStore,
  thread: SignalTarget,
  cells: ControlCells,
  signal: number,
): ClaimedQueuedValue | undefined {
  const pending = store.threadPending(thread.key)
  const deliverable = caughtSignals(pending & ~thread.signals.mask, cells)
  const sent =
    (deliverable & signalBit(signal)) === 0n
      ? undefined
      : store.takeThreadSignal(thread.key, signal)
  publishThreadHint(thread.signals, store.threadPending(thread.key), cells)
  return sent
}

/** `signal_pending` on a secondary: (the thread's set ∪ the process's pending) ∩ its mask. */
export function threadPendingSignals(
  store: ThreadSignalStore,
  thread: SignalTarget,
  cells: ControlCells,
): bigint {
  return (store.threadPending(thread.key) | pendingSignalBits(cells)) & thread.signals.mask
}

/** Whether the owner holds a caught, unblocked signal the thread has not claimed yet. */
export function hasThreadSignal(record: ThreadSignals | undefined): boolean {
  const hint = record?.hint
  return hint !== undefined && controlLoad(hint, 0) !== NO_THREAD_SIGNAL
}
