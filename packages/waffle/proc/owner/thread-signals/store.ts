// Every pending signal whose siginfo the process owner holds: the ones sent to a process, the ones
// sent to its main thread and the ones sent to each secondary. A process signal from `kill`,
// a terminal or a child normally lives in the cell's SIGNAL_PENDING bit. At exec, simultaneous
// private and process deliveries may both need records to preserve their order.

import { controlLoad } from "../../control.js"
import { type directoryState, isCollectedProcess } from "../../directory.js"
import { objectFreeze } from "../../intrinsics.ts"
import {
  clearQueuedPendingBit,
  clearSignalPendingBit,
  demoteQueuedPending,
  isDeliverableCell,
  isWaitableQueuedCell,
  publishQueuedValue,
  publishTimerPendingBit,
  type PublishedSignalAction,
  QueuedValueAction,
  SignalAction,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SIGNAL_QUEUED_PENDING,
  signalBit,
} from "../../signals.js"
import { Signal } from "../../types.js"
import type { OwnerRoot } from "../spawn.ts"
import { holdStoppedDefault } from "./shared.ts"
import { type ClaimedSignalInfo, type ClaimedQueuedValue, SiCode } from "../timer-codec.js"

type DirectoryProcess = ReturnType<typeof directoryState>

/**
 * A POSIX timer's signal. The timer keeps this record and the store only refers to it, so an
 * expiry while the signal is pending adds to `overrun` instead of queueing again.
 */
export interface TimerExpiry {
  readonly code: typeof SiCode.SI_TIMER
  readonly timerId: number
  readonly sivalLo: number
  readonly sivalHi: number
  /** Expiries since the one that made the signal pending. */
  overrun: number
  /** `overrun` as of the last claim, which `timer_getoverrun` reports. */
  claimedOverrun: number
}

// Exec drops sender information, but a blocked private delivery still belongs to main.
const inheritedSignal = objectFreeze({ code: SiCode.SI_USER, pid: 0, status: 0 } as const)
type PendingRecord = ClaimedQueuedValue | TimerExpiry | typeof inheritedSignal

/** The siginfo a claim returns for `record`. Claiming a timer's signal starts a new overrun count. */
function claimRecord(record: PendingRecord): ClaimedSignalInfo {
  if (record.code !== SiCode.SI_TIMER) return record
  const { code, timerId, sivalLo, sivalHi, overrun } = record
  record.claimedOverrun = overrun
  record.overrun = 0
  return { code, timerId, sivalLo, sivalHi, overrun }
}

/** One of Linux's pending sets: the records of each signal, oldest first. */
class PendingSet {
  private readonly records = new Map<number, PendingRecord[]>()

  get empty(): boolean {
    return this.records.size === 0
  }

  has(signal: number): boolean {
    return this.records.has(signal)
  }

  holds(signal: number, record: PendingRecord): boolean {
    return this.records.get(signal)?.includes(record) === true
  }

  add(signal: number, record: PendingRecord): void {
    const queue = this.records.get(signal)
    if (queue) queue.push(record)
    else this.records.set(signal, [record])
  }

  take(signal: number): PendingRecord | undefined {
    const queue = this.records.get(signal)
    const record = queue?.shift()
    if (queue?.length === 0) this.records.delete(signal)
    return record
  }

  remove(signal: number, record: PendingRecord): boolean {
    const queue = this.records.get(signal)
    const index = queue?.indexOf(record) ?? -1
    if (!queue || index < 0) return false
    queue.splice(index, 1)
    if (queue.length === 0) this.records.delete(signal)
    return true
  }

  drop(signal: number): void {
    this.records.delete(signal)
  }

  signals(): IterableIterator<number> {
    return this.records.keys()
  }

  /** The signals with a sent value, as opposed to only timers' expiries. */
  valueSignals(): number[] {
    return Array.from(this.records)
      .filter(([, queue]) => queue.some((record) => record.code !== SiCode.SI_TIMER))
      .map(([signal]) => signal)
  }

  bits(): bigint {
    let set = 0n
    for (const signal of this.records.keys()) set |= signalBit(signal)
    return set
  }
}

interface ProcessPending {
  readonly shared: PendingSet
  main: PendingSet
}

/** Which of a process's sets a sent signal joins. */
export const ProcessSet = objectFreeze({
  /** The process's, which any of its threads may take from: `sigqueue`. */
  SHARED: "shared",
  /** The main thread's own: `thread_kill`. */
  MAIN: "main",
} as const satisfies Record<string, keyof ProcessPending>)
export type ProcessSet = (typeof ProcessSet)[keyof typeof ProcessSet]

/**
 * One root's pending signals. Only owner turns add to it or take from it, so no claim races
 * another. `shared` is the process's: any of its threads may take from it. `main` is the main
 * thread's own, and every secondary has a set of its own, keyed by its image.
 *
 * A process's SIGNAL_QUEUED_PENDING bit tells the main Worker that `shared` or `main` holds the
 * signal. The CAS that accepts a record sets it and `sync` clears it; nothing else writes it. So
 * a secondary that takes the shared record leaves the bit standing for the main thread's.
 */
export class PendingSignals {
  private readonly processes = new Map<number, ProcessPending>()
  private readonly threads = new Map<number, PendingSet>()

  /** Processes with a record pending. */
  get activeProcessCount(): number {
    return this.processes.size
  }

  private entry(logicalPid: number): ProcessPending {
    const existing = this.processes.get(logicalPid)
    if (existing) return existing
    const created = { shared: new PendingSet(), main: new PendingSet() }
    this.processes.set(logicalPid, created)
    return created
  }

  /** Make the cell's bit match the store after records of `signal` left it. */
  private sync(row: DirectoryProcess, signal: number): void {
    const logicalPid = row.processIdentity.pid
    const pending = this.processes.get(logicalPid)
    if (pending?.shared.has(signal) || pending?.main.has(signal)) return
    if (pending?.shared.empty && pending.main.empty) this.processes.delete(logicalPid)
    clearQueuedPendingBit(row.signals.signalState, signal, row.signals.interrupt)
  }

  /**
   * Keep a sent signal with its siginfo in one of the process's sets, where the cell keeps it
   * pending: blocked or handled. A set keeps the first delivery of a signal and drops later ones.
   */
  publishValue(
    row: DirectoryProcess,
    set: ProcessSet,
    signal: number,
    value: ClaimedQueuedValue,
  ): QueuedValueAction {
    const logicalPid = row.processIdentity.pid
    if (this.processes.get(logicalPid)?.[set].has(signal)) return QueuedValueAction.PENDING
    const { signalState, interrupt } = row.signals
    const action = publishQueuedValue(signalState, signal, set === ProcessSet.MAIN, interrupt)
    if (action === QueuedValueAction.HANDLED || action === QueuedValueAction.BLOCKED)
      this.entry(logicalPid)[set].add(signal, value)
    return action
  }

  /** Deliver a timer's expiry. One the cell keeps pending joins `shared` beside any other record. */
  publishExpiry(
    root: OwnerRoot,
    row: DirectoryProcess,
    signal: number,
    expiry: TimerExpiry,
  ): PublishedSignalAction {
    const { signalState, interrupt } = row.signals
    const action = holdStoppedDefault(root, row, signal, SIGNAL_QUEUED_PENDING)
      ? SignalAction.BLOCKED
      : publishTimerPendingBit(signalState, signal, interrupt)
    if (action === SignalAction.HANDLED || action === SignalAction.BLOCKED)
      this.entry(row.processIdentity.pid).shared.add(signal, expiry)
    return action
  }

  holdsExpiry(logicalPid: number, signal: number, expiry: TimerExpiry): boolean {
    return this.processes.get(logicalPid)?.shared.holds(signal, expiry) === true
  }

  /** Discard a timer's pending expiry from the process of `row`. */
  dropExpiry(row: DirectoryProcess, signal: number, expiry: TimerExpiry): void {
    if (this.processes.get(row.processIdentity.pid)?.shared.remove(signal, expiry))
      this.sync(row, signal)
  }

  /** Signals sent to the main thread alone, before a mask change consumes their records. */
  mainPending(logicalPid: number): bigint {
    return this.processes.get(logicalPid)?.main.bits() ?? 0n
  }

  /** The signals with a record in the process's shared set. */
  sharedPending(logicalPid: number): bigint {
    return this.processes.get(logicalPid)?.shared.bits() ?? 0n
  }

  /**
   * Take `signal` for the main thread, from its own set before the shared one as Linux's
   * `dequeue_signal` does. A handler claims only an unblocked, caught signal; `sigtimedwait` and
   * `signalfd` pass `allowBlocked`.
   */
  claim(row: DirectoryProcess, signal: number, allowBlocked = false): ClaimedSignalInfo | null {
    if (row.processKind === "thread") return null
    const pending = this.processes.get(row.processIdentity.pid)
    const set = pending?.main.has(signal) ? pending.main : pending?.shared
    return this.claimFrom(set, row, signal, allowBlocked)
  }

  /** Take shared `signal` for a secondary, whatever the main thread's mask. */
  claimShared(row: DirectoryProcess, signal: number): ClaimedSignalInfo | null {
    return this.claimFrom(this.processes.get(row.processIdentity.pid)?.shared, row, signal, true)
  }

  private claimFrom(
    set: PendingSet | undefined,
    row: DirectoryProcess,
    signal: number,
    allowBlocked: boolean,
  ): ClaimedSignalInfo | null {
    if (!set?.has(signal)) {
      this.sync(row, signal)
      return null
    }
    const cell = controlLoad(row.signals.signalState, signal)
    const claimable = allowBlocked ? isWaitableQueuedCell(cell) : isDeliverableCell(cell)
    const record = claimable ? set.take(signal) : undefined
    if (!record) return null
    this.sync(row, signal)
    return claimRecord(record)
  }

  /** Drop every record of `signals` from the process's own two sets. */
  dropSignals(row: DirectoryProcess, signals: Iterable<number>): void {
    const pending = this.processes.get(row.processIdentity.pid)
    if (!pending) return
    for (const signal of signals) {
      pending.shared.drop(signal)
      pending.main.drop(signal)
      this.sync(row, signal)
    }
  }

  /**
   * Discard everything pending of `signals` on the process's `rows`, the cells' standard
   * deliveries included: what `SIGCONT` does to stop signals, and a stop signal to `SIGCONT`.
   */
  discard(rows: readonly DirectoryProcess[], signals: readonly number[]): void {
    for (const row of rows) {
      if (row.processKind === "thread") continue
      try {
        for (const signal of signals)
          clearSignalPendingBit(row.signals.signalState, signal, row.signals.interrupt)
        this.dropSignals(row, signals)
      } catch (error) {
        if (!isCollectedProcess(error)) throw error
      }
    }
  }

  /**
   * A secondary sealed exec and fenced the cells with its mask and queued bits. Transfer its
   * records before retiring the old main's, so a signal pending on both keeps its queued bit.
   */
  adoptExecThread(row: DirectoryProcess, key: number): void {
    const pid = row.processIdentity.pid
    const caller = this.threads.get(key)
    const pending = caller ? this.entry(pid) : this.processes.get(pid)
    if (!pending) return
    const old = pending.main
    pending.main = caller ?? new PendingSet()
    this.threads.delete(key)
    for (const signal of old.signals()) this.sync(row, signal)
  }

  /**
   * Exec drops timers and sender information. A shared delivery on its own becomes a standard bit.
   * Blocked private deliveries stay in main's set until a wait, handler or default takes them.
   * An unblocked one must act during the exec reset, just like a shared delivery.
   */
  demoteForExec(row: DirectoryProcess): void {
    const pending = this.processes.get(row.processIdentity.pid)
    if (!pending) return
    const cells = row.signals.signalState
    const { shared, main } = pending
    for (const signal of shared.valueSignals()) demoteQueuedPending(cells, signal)
    for (const signal of shared.signals()) {
      shared.drop(signal)
      this.sync(row, signal)
    }
    for (const signal of Array.from(main.signals())) {
      main.drop(signal)
      const cell = controlLoad(cells, signal)
      if ((cell & SIGNAL_BLOCKED) === 0) {
        demoteQueuedPending(cells, signal)
        this.sync(row, signal)
        continue
      }
      main.add(signal, inheritedSignal)
      // A waiter takes standard bits before asking the owner. Keep both copies in the store
      // so its first claim consumes the private one. SIGCHLD's standard bit owns child status.
      if ((cell & SIGNAL_PENDING) === 0 || signal === Signal.SIGCHLD) continue
      shared.add(signal, inheritedSignal)
      clearSignalPendingBit(cells, signal)
    }
  }

  /** The process ended: nothing is delivered from its sets, and no one reads its cells again. */
  dropProcess(logicalPid: number): void {
    this.processes.delete(logicalPid)
  }

  /** Drop the sets of every process not in `live`. */
  reconcileDeadProcesses(live: ReadonlySet<number>): void {
    for (const logicalPid of Array.from(this.processes.keys()))
      if (!live.has(logicalPid)) this.processes.delete(logicalPid)
  }

  /** The signals pending on secondary `key` alone. */
  threadPending(key: number): bigint {
    return this.threads.get(key)?.bits() ?? 0n
  }

  /** Make `signal` pending on secondary `key`. A signal already pending keeps its first siginfo. */
  addThread(key: number, signal: number, sent: ClaimedQueuedValue): void {
    const set = this.threads.get(key) ?? new PendingSet()
    if (set.has(signal)) return
    set.add(signal, sent)
    this.threads.set(key, set)
  }

  /** Take `signal` from secondary `key`'s set with the siginfo it was sent with. */
  takeThread(key: number, signal: number): ClaimedSignalInfo | undefined {
    const set = this.threads.get(key)
    const record = set?.take(signal)
    if (set?.empty) this.threads.delete(key)
    return record && claimRecord(record)
  }

  /** Remove `signals` from secondary `key`'s set. */
  discardThread(key: number, signals: bigint): void {
    const set = this.threads.get(key)
    if (!set) return
    for (const signal of Array.from(set.signals()))
      if ((signals & signalBit(signal)) !== 0n) set.drop(signal)
    if (set.empty) this.threads.delete(key)
  }

  /** Secondary `key` exited or retired: its set goes with it. */
  dropThread(key: number): void {
    this.threads.delete(key)
  }

  dispose(): void {
    this.processes.clear()
    this.threads.clear()
  }
}
