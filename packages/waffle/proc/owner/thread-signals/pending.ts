import { NO_THREAD_SIGNAL } from "../../../core/control/park-lane.js"
import { type ControlCells, controlLoad, controlStore } from "../../control.js"
import { directoryState, type DirectoryHandle } from "../../directory.js"
import { objectFreeze } from "../../intrinsics.ts"
import {
  CATCHABLE_SIGNALS_MASK,
  defaultSignalTerminates,
  SIGNAL_SEALED,
  signalBit,
  SignalDisposition,
  SignalMaskHow,
  signalDisposition,
  signalMask,
  stopsByDefault,
} from "../../signals.js"
import { ProcessErrno, ProcessError, Signal } from "../../types.js"
import type { ClaimedSignalInfo } from "../timer-codec.js"
import type { PendingSignals } from "./store.ts"

/**
 * A shared secondary thread's mask and hint, kept by the process owner. Its pending signals live
 * in the owner's store with the siginfo each was sent with (`PendingSignals`);
 * the park-lane hint only tells the thread to claim one. Every change to the set, the mask, a
 * disposition or the process's shared signals rewrites the hint in the same owner turn
 * (`publishThreadHint`, `routeSharedSignals`).
 */
export interface ThreadSignals {
  /** The thread's own mask: its creator's at admission, then changed by its own `signal_mask`. */
  mask: bigint
  /** The thread's `ParkLaneWord.THREAD_SIGNAL` cell, dropped when the image retires. */
  hint?: Int32Array
  /**
   * The process's shared caught signals this thread is the receiver of, as of the owner's last
   * routing turn. They stay in the process cells until a thread takes them.
   */
  routed: bigint
}

/** The signal record a new secondary starts with, or none for a member's thread. */
export function createThreadSignals(
  mask: bigint | undefined,
  hint: Int32Array,
): ThreadSignals | undefined {
  return mask === undefined ? undefined : { mask, hint, routed: 0n }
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
export function lowestSignal(set: bigint): number {
  if (set === 0n) return 0
  let signal = 1
  while ((set & signalBit(signal)) === 0n) signal++
  return signal
}

/** What delivering a thread's signal does under the process's current disposition. */
export const ThreadSignalFate = objectFreeze({
  /** A handler runs on the thread: the signal stays pending until the thread claims it. */
  CAUGHT: 0,
  /** Ignored, a default that ignores or continues, or a protected init's default: removed. */
  DISCARD: 1,
  /** A terminating default: removed, and the process ends by the signal. */
  TERMINATE: 2,
  /** A stopping default: removed, and the process stops. */
  STOP: 3,
} as const)
export type ThreadSignalFate = (typeof ThreadSignalFate)[keyof typeof ThreadSignalFate]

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

/** A shared signal no handler catches, and what the process does with it as a whole. */
export interface SharedDefaultAction {
  readonly signal: number
  readonly fate: Exclude<ThreadSignalFate, typeof ThreadSignalFate.CAUGHT>
}

/** Linux next_signal prefers these numbers even for a process-directed kill. */
const SYNCHRONOUS_MASK =
  signalBit(Signal.SIGILL) |
  signalBit(Signal.SIGTRAP) |
  signalBit(Signal.SIGBUS) |
  signalBit(Signal.SIGFPE) |
  signalBit(Signal.SIGSEGV) |
  signalBit(Signal.SIGSYS)

/**
 * Shared signals a secondary (or, on resume, the main image) leaves unblocked and no handler
 * catches, synchronous signals first and then lowest number first. Any thread that would
 * take one acts for the whole process, whatever the main thread's mask.
 */
export function sharedDefaultActions(
  threads: readonly SignalTarget[],
  cells: ControlCells,
  shared: bigint,
  protectedInit: boolean,
  resuming = false,
): SharedDefaultAction[] {
  let open = 0n
  for (const thread of threads) open |= CATCHABLE_SIGNALS_MASK & ~thread.signals.mask
  const actions: SharedDefaultAction[] = []
  const blocked = signalMask(cells)
  const eligible = resuming ? open | ~blocked : open & blocked
  for (let rest = shared & eligible; rest !== 0n;) {
    const signal = lowestSignal(rest & SYNCHRONOUS_MASK || rest)
    rest &= ~signalBit(signal)
    const fate = fateOf(cells, signal, protectedInit)
    if (fate !== ThreadSignalFate.CAUGHT) actions.push({ signal, fate })
  }
  return actions
}

/**
 * Rewrite the hint from the pending set, the shared signals routed to the thread, the mask and
 * the dispositions: the lowest of them that is unblocked and caught, or `NO_THREAD_SIGNAL`.
 * Waking the thread is the sender's part.
 */
function publishThreadHint(record: ThreadSignals, pending: bigint, cells: ControlCells): void {
  const hint = record.hint
  if (!hint) return
  const next = lowestSignal(caughtSignals((pending | record.routed) & ~record.mask, cells))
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
  store: PendingSignals,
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
  if (delivered !== 0n) store.discardThread(thread.key, delivered)
  publishThreadHint(thread.signals, pending & ~delivered, cells)
  return { fatal, stop }
}

/**
 * Whether `signal` is in the thread's set and its mask leaves it unblocked. After a delivery that
 * means caught: the thread has a handler to run for it.
 */
export function deliverableThreadSignal(
  store: PendingSignals,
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
  store: PendingSignals,
  thread: SignalTarget,
  cells: ControlCells,
  signal: number,
  protectedInit: boolean,
): ThreadDelivery {
  if (discardsEvenBlocked(cells, signal)) store.discardThread(thread.key, signalBit(signal))
  return deliverThreadSignals(store, thread, cells, protectedInit)
}

/** `SIG_IGN`, or `SIG_DFL` with an ignore default: Linux's `sig_handler_ignored`. */
export function discardsEvenBlocked(cells: ControlCells, signal: number): boolean {
  const disposition = signalDisposition(cells, signal)
  if (disposition === SignalDisposition.IGNORE) return true
  return (
    disposition === SignalDisposition.DEFAULT &&
    !defaultSignalTerminates(signal) &&
    !stopsByDefault(signal)
  )
}

/**
 * Remove `signals` from the thread's set and from what the process routed to it (the stop and
 * continue discards), and rewrite the hint. The caller discards them from the process too.
 */
export function discardThreadSignals(
  store: PendingSignals,
  thread: SignalTarget,
  cells: ControlCells,
  signals: readonly number[],
): void {
  let set = 0n
  for (const signal of signals) set |= signalBit(signal)
  store.discardThread(thread.key, set)
  thread.signals.routed &= ~set
  publishThreadHint(thread.signals, store.threadPending(thread.key), cells)
}

/**
 * `claim_signal` on a secondary, for the signal its hint named: take `signal` if it is still
 * unblocked and caught, from the thread's own set with the siginfo it was sent with, or else,
 * when the process routed it to this thread, from the process through `takeShared`. Otherwise
 * nothing. The thread's own set comes first, as Linux's `dequeue_signal` takes the private set
 * before the shared one. Rewrites the hint.
 */
export function claimThreadSignal(
  store: PendingSignals,
  thread: SignalTarget,
  cells: ControlCells,
  signal: number,
  takeShared: (signal: number) => ClaimedSignalInfo | undefined,
): ClaimedSignalInfo | undefined {
  const record = thread.signals
  const bit = signalBit(signal)
  const pending = store.threadPending(thread.key)
  const deliverable = caughtSignals((pending | record.routed) & ~record.mask, cells)
  let sent: ClaimedSignalInfo | undefined
  if ((deliverable & pending & bit) !== 0n) sent = store.takeThread(thread.key, signal)
  else if ((deliverable & bit) !== 0n) sent = takeShared(signal)
  if (sent !== undefined) record.routed &= ~bit
  publishThreadHint(record, store.threadPending(thread.key), cells)
  return sent
}

/**
 * `signal_pending` on a secondary: (the thread's set ∪ the process's shared pending signals) ∩
 * its mask, Linux's `do_sigpending`. `shared` leaves out the main image's own `thread_kill`s.
 */
export function threadPendingSignals(
  store: PendingSignals,
  thread: SignalTarget,
  shared: bigint,
): bigint {
  return (store.threadPending(thread.key) | shared) & thread.signals.mask
}

/**
 * Route the process's shared caught signals and rewrite every secondary's hint. A signal the
 * main image's mask (the cells) leaves unblocked stays the main image's, as Linux's
 * `complete_signal` tries the target task first. Otherwise it goes to the first thread, in
 * thread order, whose own mask leaves it unblocked, as gVisor's `findSignalReceiverLocked` picks;
 * otherwise to nobody, and it stays pending on the process. Returns the threads that gained a
 * signal they were not routed before, for the caller to wake.
 */
export function routeSharedSignals<T extends SignalTarget>(
  store: PendingSignals,
  threads: readonly T[],
  cells: ControlCells,
  shared: bigint,
): T[] {
  let rest = caughtSignals(shared, cells) & signalMask(cells)
  const gained: T[] = []
  for (const thread of threads) {
    const record = thread.signals
    const routed = rest & ~record.mask
    rest &= ~routed
    const fresh = routed & ~record.routed
    record.routed = routed
    publishThreadHint(record, store.threadPending(thread.key), cells)
    if (fresh !== 0n) gained.push(thread)
  }
  return gained
}

/** Whether the owner holds a caught, unblocked signal the thread has not claimed yet. */
export function hasThreadSignal(record: ThreadSignals | undefined): boolean {
  const hint = record?.hint
  return hint !== undefined && controlLoad(hint, 0) !== NO_THREAD_SIGNAL
}
