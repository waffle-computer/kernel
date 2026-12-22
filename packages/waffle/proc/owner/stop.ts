import { RuntimeSignalFlags, RuntimeSignalMode } from "../../core/control/signal-restart.js"
import { controlCasCommitted, controlLoad, controlNotify, controlStore } from "../control.js"
import { NO_SIGCHLD_INFO, RunState, SigchldCode, SigchldFlags } from "../directory/admission.js"
import {
  directoryGroupMembers,
  directoryLogicalMembers,
  directoryState,
  isCollectedProcess,
  isSyntheticRootRow,
  wakeDirectory,
} from "../directory.js"
import { atomicsStore } from "../intrinsics.ts"
import {
  claimOutcome,
  clearWaitStopEvent,
  publishWaitContEvent,
  publishWaitStopEvent,
  readOutcome,
  type OutcomeWord,
} from "../outcome.js"
import {
  applySignalDisposition,
  changeSignalMask,
  checkedSignalNumber,
  clearSignalPendingBit,
  encodeJobStop,
  JOB_STOP_ACK_FUTEX,
  fixedSignalMask,
  publishSignal,
  SIGNAL_PENDING,
  SignalDisposition,
  signalMask,
  STOP_SIGNALS,
  armSignalHint,
  wakeParkWord,
  SignalAction,
  SignalDispositionOutcome,
  type PublishedSignalAction,
} from "../signals.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js"
import type { TtyParkContext } from "../tty/controller.js"
import type { OwnerLaneView } from "./lane.js"
import type { OwnerImage, OwnerRoot } from "./spawn.js"
import { isProtectedInit } from "../directory/boot-state.js"
import { MAIN_THREAD_ID } from "../directory/arbiter.js"
import { memberDisposition } from "./directory-siblings.js"
import { notifyParentChildState } from "./sigchld.js"
import {
  discardsEvenBlocked,
  discardThreadSignals,
  type SharedDefaultAction,
  sweepThreadDisposition,
  type ThreadDelivery,
  ThreadSignalFate,
} from "./thread-signals/pending.ts"
import { holdStoppedDefault, routeProcessSignals } from "./thread-signals/shared.ts"

type DirectoryProcess = ReturnType<typeof directoryState>

interface LogicalMemberEntry {
  readonly slot: number
  readonly pid: number
  readonly generation: number
}

interface LogicalStopRecord {
  readonly stopToken: number
  readonly signal: number
  uncatchable: boolean
  state: "stopping" | "stopped"
}

export interface LogicalStopStore {
  /** A committed sleeper remains a quiescent logical member after its physical image stops. */
  readonly sleepingEpochs: Map<number, number>
  /** Keyed by `logicalPid` -> `"${pid}:${generation}"` -> published member entry. */
  readonly logicalMembers: Map<number, Map<string, LogicalMemberEntry>>
  /** Active logical-process job stops keyed by `logicalPid`. */
  readonly logicalStops: Map<number, LogicalStopRecord>
  /** `logicalPid`s whose stop is currently `"stopping"` (awaiting member quiescence). */
  readonly pendingStops: Set<number>
  /** Edge-trigger set of previously non-orphaned `"${sid}:${pgid}"` groups. */
  readonly nonOrphanedGroups: Set<string>
  /** Reconsider a deferred fork after continue or cancellation of an incomplete stop. */
  onResume?: (logicalPid: number) => void
  nextStopToken: number
  /** Optional owner hook resolving an active `imageKey` to its live directory row. */
  resolveImageRow?: (imageKey: number) => DirectoryProcess | undefined
}

export interface LogicalJobControlDelivery {
  readonly delivered: boolean
  readonly stopped: boolean
  readonly handled: boolean
  readonly pids: readonly number[]
}

export interface GuestMaskOutcome {
  readonly result: number
  readonly previous: bigint
  readonly fatalPids: readonly number[]
  readonly fatalSignal: number
}

export function createLogicalStopStore(
  resolveImageRow?: (imageKey: number) => DirectoryProcess | undefined,
): LogicalStopStore {
  return {
    sleepingEpochs: new Map(),
    logicalMembers: new Map(),
    logicalStops: new Map(),
    pendingStops: new Set(),
    nonOrphanedGroups: new Set(),
    nextStopToken: 1,
    ...(resolveImageRow ? { resolveImageRow } : {}),
  }
}

function memberKey(pid: number, generation: number): string {
  return `${pid}:${generation}`
}

function nextStopToken(store: LogicalStopStore): number {
  const token = store.nextStopToken
  store.nextStopToken = (token % 0x1ffffff) + 1
  return token
}

function tryLoadRow(
  directory: SharedArrayBuffer,
  slot: number,
  pid: number,
): DirectoryProcess | undefined {
  try {
    return directoryState({ directory, slot, pid })
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

function findRetainedAnchor(
  directory: SharedArrayBuffer,
  logicalPid: number,
): DirectoryProcess | undefined {
  for (const row of directoryLogicalMembers(directory, logicalPid)) {
    if (row.pid === logicalPid && row.processKind === "process") return row
  }
  return undefined
}

function rowUnexited(row: DirectoryProcess): boolean {
  try {
    return readOutcome(row.signals.outcome) === null
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function wakeRootRowParks(root: OwnerRoot, pid: number): void {
  const parks = root.imageParks?.get(pid)
  if (!parks) return
  for (const park of parks) wakeParkWord(park)
}

function safeWriteJobStop(root: OwnerRoot, row: DirectoryProcess, word: number): void {
  if (!row.signals.jobStop) return
  try {
    controlStore(row.signals.jobStop, 0, word)
    controlNotify(row.signals.jobStop, 0)
    controlNotify(row.signals.interrupt, 0)
    wakeRootRowParks(root, row.pid)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function safeNotifyHandled(root: OwnerRoot, row: DirectoryProcess, signal: number): void {
  try {
    if (readOutcome(row.signals.outcome) !== null) return
    armSignalHint(row.signals.interrupt, signal)
    controlNotify(row.signals.interrupt, 0)
    wakeRootRowParks(root, row.pid)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/** Remove `signals` from the pending set of every secondary of `row` (Linux flushes each thread). */
function discardRowThreadSignals(
  root: OwnerRoot,
  row: DirectoryProcess,
  signals: readonly number[],
): void {
  const store = root.pendingSignals
  const threads = root.threads?.signalThreads(row.pid)
  if (!store || !threads || threads.length === 0) return
  try {
    const cells = row.signals.signalState
    for (const thread of threads) discardThreadSignals(store, thread, cells, signals)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function safeClearPending(row: DirectoryProcess, signal: number): void {
  if (row.processKind === "thread") return
  try {
    clearSignalPendingBit(row.signals.signalState, signal, row.signals.interrupt)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function tryWithdrawUnconsumedPending(row: DirectoryProcess, signal: number): boolean {
  for (;;) {
    const previous = controlLoad(row.signals.signalState, signal)
    if ((previous & SIGNAL_PENDING) === 0) return false
    const next = previous & ~SIGNAL_PENDING
    if (controlCasCommitted(row.signals.signalState, signal, previous, next)) return true
  }
}

type CommittedSignalAction = Exclude<PublishedSignalAction, typeof SignalAction.SEALED>

function revalidateCommittedSignal(
  row: DirectoryProcess,
  signal: number,
  action: CommittedSignalAction,
): CommittedSignalAction | undefined {
  try {
    if (readOutcome(row.signals.outcome) === null) return action
    if (action !== SignalAction.HANDLED && action !== SignalAction.BLOCKED) return undefined
    return tryWithdrawUnconsumedPending(row, signal) ? undefined : action
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return action === SignalAction.HANDLED || action === SignalAction.BLOCKED ? action : undefined
  }
}

function safePublishSignal(
  row: DirectoryProcess,
  signal: number,
): PublishedSignalAction | undefined {
  let action: ReturnType<typeof publishSignal>
  try {
    if (readOutcome(row.signals.outcome) !== null) return undefined
    action = publishSignal(row.signals.signalState, signal)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
  if (action === SignalAction.SEALED) return undefined
  return revalidateCommittedSignal(row, signal, action)
}

function safeReadOutcome(row: DirectoryProcess): ReturnType<typeof readOutcome> | "collected" {
  try {
    return readOutcome(row.signals.outcome)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return "collected"
  }
}

function safeUpdateAnchorOutcome(
  anchor: DirectoryProcess | undefined,
  update: (outcome: OutcomeWord) => void,
): void {
  if (!anchor) return
  try {
    update(anchor.signals.outcome)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/** The run state the owner's stop record gives `logicalPid`. */
function runStateOf(root: OwnerRoot, logicalPid: number): RunState {
  const record = root.jobControl.logicalStops.get(logicalPid)
  if (!record)
    return root.jobControl.sleepingEpochs.has(logicalPid) ? RunState.SLEEPING : RunState.RUNNING
  // Linux reports a stop that waits on member quiescence as sleeping, and only a completed one
  // as stopped.
  return record.state === "stopped" ? RunState.STOPPED : RunState.SLEEPING
}

/**
 * The only writer of the anchor row's run-state word, which `/proc` reads. Every owner turn that
 * changes the run state of `logicalPid` calls it once that change is recorded.
 */
export function publishRunState(root: OwnerRoot, logicalPid: number): void {
  const anchor = findRetainedAnchor(root.directory, logicalPid)
  if (!anchor) return
  try {
    controlStore(anchor.runState, 0, runStateOf(root, logicalPid))
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function safeImageGeneration(row: DirectoryProcess): number {
  try {
    return Math.abs(controlLoad(row.imageAdmission, 0))
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return 0
  }
}

function safeRowMembership(
  row: DirectoryProcess,
): { readonly pgid: number; readonly sid: number } | undefined {
  try {
    return {
      pgid: controlLoad(row.membership, 0),
      sid: controlLoad(row.membership, 1),
    }
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

/** True when no live member in `(sessionId, pgid)` has a live logical parent in `sessionId` with a different pgid. */
export function isOrphanedProcessGroupLive(
  directory: SharedArrayBuffer,
  sessionId: number,
  pgid: number,
  liveLogicalPids?: ReadonlySet<number>,
): boolean {
  if (sessionId <= 0 || pgid <= 0) return true
  for (const row of directoryGroupMembers(directory, pgid)) {
    if (isSyntheticRootRow(directory, row)) continue
    const mem = safeRowMembership(row)
    if (!mem || mem.sid !== sessionId) continue
    const live = liveLogicalPids ? liveLogicalPids.has(row.processIdentity.pid) : rowUnexited(row)
    if (!live) continue
    if (
      hasQualifyingParent(
        directory,
        row.processIdentity.parentPid,
        sessionId,
        pgid,
        liveLogicalPids,
      )
    )
      return false
  }
  return true
}

function hasQualifyingParent(
  directory: SharedArrayBuffer,
  parentLogicalPid: number,
  sessionId: number,
  pgid: number,
  liveLogicalPids?: ReadonlySet<number>,
): boolean {
  if (parentLogicalPid <= 0) return false
  if (liveLogicalPids && !liveLogicalPids.has(parentLogicalPid)) return false
  for (const parentRow of directoryLogicalMembers(directory, parentLogicalPid)) {
    if (!liveLogicalPids && !rowUnexited(parentRow)) continue
    const mem = safeRowMembership(parentRow)
    if (mem && mem.sid === sessionId && mem.pgid !== pgid) return true
  }
  return false
}

/** Record a newly published `(pid, generation)` execution intent (Turn C spawn, exec-commit, or root admission). */
export function addLogicalMember(
  root: OwnerRoot,
  logicalPid: number,
  slot: number,
  pid: number,
  generation: number,
  row?: DirectoryProcess,
): void {
  const store = root.jobControl
  let members = store.logicalMembers.get(logicalPid)
  if (!members) {
    members = new Map()
    store.logicalMembers.set(logicalPid, members)
  }
  members.set(memberKey(pid, generation), { slot, pid, generation })
  const active = store.logicalStops.get(logicalPid)
  if (!active) return
  const target = row ?? tryLoadRow(root.directory, slot, pid)
  if (target) safeWriteJobStop(root, target, encodeJobStop(active.signal, active.stopToken))
}

/** Discharge `(pid, generation)` ONLY on positive physical-stop proof (`image-stopped`) or launch rollback. */
export function removeLogicalMember(
  root: OwnerRoot,
  logicalPid: number,
  pid: number,
  generation: number,
): void {
  const store = root.jobControl
  const members = store.logicalMembers.get(logicalPid)
  if (!members) return
  members.delete(memberKey(pid, generation))
  if (members.size === 0) {
    store.logicalMembers.delete(logicalPid)
    store.logicalStops.delete(logicalPid)
    store.pendingStops.delete(logicalPid)
    publishRunState(root, logicalPid)
    root.threads?.settleLogical(logicalPid)
    return
  }
  reconcilePendingLogicalStops(root)
}

/** True when `logicalPid` currently has an active stop (`"stopping"` or `"stopped"`). */
export function isLogicalProcessStopped(root: OwnerRoot, logicalPid: number): boolean {
  return root.jobControl.logicalStops.has(logicalPid)
}

/** True only when `logicalPid` is in a completed job stop (`"stopped"`), matching Linux `SIGNAL_STOP_STOPPED`. */
export function hasCompletedLogicalStop(root: OwnerRoot, logicalPid: number): boolean {
  return root.jobControl.logicalStops.get(logicalPid)?.state === "stopped"
}

function isMemberQuiescent(
  root: OwnerRoot,
  member: LogicalMemberEntry,
  stopToken: number,
): boolean {
  if (root.jobControl.sleepingEpochs.get(member.pid) === member.generation) return true
  const quorum = root.threads?.quorumAcked(member.pid, member.generation, stopToken)
  if (quorum !== undefined) return quorum
  const row = tryLoadRow(root.directory, member.slot, member.pid)
  if (!row || !row.signals.jobStopAck) return false
  try {
    if (controlLoad(row.imageAdmission, 0) !== member.generation) return false
    const ack = controlLoad(row.signals.jobStopAck, 0)
    return ack === stopToken || ack === JOB_STOP_ACK_FUTEX
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

/** Advance any `"stopping"` logical processes whose members have all positively acknowledged quiescence. */
export function reconcilePendingLogicalStops(root: OwnerRoot): void {
  const store = root.jobControl
  if (store.pendingStops.size === 0) return
  let woke = false
  for (const logicalPid of Array.from(store.pendingStops)) {
    if (tryCompleteOneLogicalStop(root, logicalPid)) woke = true
  }
  if (woke) wakeDirectory(root.directory)
}

function tryCompleteOneLogicalStop(root: OwnerRoot, logicalPid: number): boolean {
  const store = root.jobControl
  const record = store.logicalStops.get(logicalPid)
  const members = store.logicalMembers.get(logicalPid)
  if (!record || record.state !== "stopping" || !members || members.size === 0) {
    store.pendingStops.delete(logicalPid)
    return false
  }
  for (const member of members.values()) {
    if (!isMemberQuiescent(root, member, record.stopToken)) return false
  }
  record.state = "stopped"
  store.pendingStops.delete(logicalPid)
  publishRunState(root, logicalPid)
  const anchor = findRetainedAnchor(root.directory, logicalPid)
  safeUpdateAnchorOutcome(anchor, (outcome) => publishWaitStopEvent(outcome, record.signal))
  notifyParentChildState(root, anchor, SigchldCode.CLD_STOPPED, record.signal)
  return true
}

/** Ensure every live directory row of `logicalPid` is tracked in `logicalMembers`. */
function ensureLiveMembersTracked(
  root: OwnerRoot,
  logicalPid: number,
  rows: readonly DirectoryProcess[],
): void {
  const store = root.jobControl
  let tracked = store.logicalMembers.get(logicalPid)
  if (!tracked) {
    tracked = new Map()
    store.logicalMembers.set(logicalPid, tracked)
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    if (!rowUnexited(row)) continue
    const gen = safeImageGeneration(row)
    if (gen <= 0) continue
    const key = memberKey(row.pid, gen)
    // Exec has already substituted the successor in this quorum while its admission
    // word still fences the predecessor. A stop must not resurrect the stopped image.
    if (tracked.has(key) || tracked.has(memberKey(row.pid, gen + 1))) continue
    tracked.set(key, { slot: row.slot, pid: row.pid, generation: gen })
  }
}

/** Initiate a job stop across every live execution member of `logicalPid`. */
export function requestLogicalStop(
  root: OwnerRoot,
  logicalPid: number,
  signal: number,
  rows?: readonly DirectoryProcess[],
): boolean {
  const store = root.jobControl
  const allRows = rows ?? directoryLogicalMembers(root.directory, logicalPid)
  if (allRows.length === 0) return false
  const anchor = findRetainedAnchor(root.directory, logicalPid)
  const anchorOutcome = anchor ? safeReadOutcome(anchor) : null
  if (
    anchorOutcome !== null &&
    anchorOutcome !== "collected" &&
    allRows.every((r) => !rowUnexited(r))
  )
    return false
  const existing = store.logicalStops.get(logicalPid)
  if (existing) {
    if (signal === Signal.SIGSTOP) existing.uncatchable = true
    return true
  }
  ensureLiveMembersTracked(root, logicalPid, allRows)
  const tracked = store.logicalMembers.get(logicalPid)
  if (!tracked || tracked.size === 0) return false
  const record: LogicalStopRecord = {
    stopToken: nextStopToken(store),
    signal,
    uncatchable: signal === Signal.SIGSTOP,
    state: "stopping",
  }
  store.logicalStops.set(logicalPid, record)
  store.pendingStops.add(logicalPid)
  publishRunState(root, logicalPid)
  const word = encodeJobStop(signal, record.stopToken)
  for (let i = 0; i < allRows.length; i++) safeWriteJobStop(root, allRows[i]!, word)
  wakeDirectory(root.directory)
  reconcilePendingLogicalStops(root)
  return true
}

/** Drop stop & membership records for logical processes with zero live rows in `liveLogicalPids`. */
export function reconcileDeadLogicalProcesses(
  root: OwnerRoot,
  liveLogicalPids: ReadonlySet<number>,
): void {
  const store = root.jobControl
  for (const logicalPid of Array.from(store.logicalStops.keys())) {
    if (liveLogicalPids.has(logicalPid)) continue
    store.logicalStops.delete(logicalPid)
    store.pendingStops.delete(logicalPid)
    publishRunState(root, logicalPid)
    root.threads?.settleLogical(logicalPid)
  }
  for (const logicalPid of Array.from(store.logicalMembers.keys())) {
    if (!liveLogicalPids.has(logicalPid)) store.logicalMembers.delete(logicalPid)
  }
  root.timers?.reconcileDeadProcesses(liveLogicalPids)
  root.pendingSignals?.reconcileDeadProcesses(liveLogicalPids)
  root.limits.reconcileDeadProcesses(liveLogicalPids)
}

/** Cancel an incomplete catchable stop (e.g. when a group becomes orphaned mid-stop) without `WCONTINUED`. */
export function cancelIncompleteCatchableStop(root: OwnerRoot, logicalPid: number): void {
  const store = root.jobControl
  const record = store.logicalStops.get(logicalPid)
  if (!record || record.state !== "stopping" || record.uncatchable) return
  store.logicalStops.delete(logicalPid)
  store.pendingStops.delete(logicalPid)
  publishRunState(root, logicalPid)
  const rows = directoryLogicalMembers(root.directory, logicalPid)
  releaseStoppedRows(root, rows)
  const anchor = findRetainedAnchor(root.directory, logicalPid)
  safeUpdateAnchorOutcome(anchor, (outcome) => clearWaitStopEvent(outcome))
  root.threads?.settleLogical(logicalPid)
  wakeDirectory(root.directory)
  root.ttys.onProcessContinued(logicalPid, new Set())
  store.onResume?.(logicalPid)
}

/** Resolve pending defaults before waking any member, even one in a different execution row. */
function releaseStoppedRows(root: OwnerRoot, rows: readonly DirectoryProcess[]): void {
  const leader = rows.find((row) => row.processKind === "process")
  if (leader && rowUnexited(leader)) {
    try {
      routeProcessSignals(root, leader, { resuming: true })
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  for (const row of rows) safeWriteJobStop(root, row, 0)
}

const EMPTY_IMAGE_KEYS: ReadonlySet<number> = new Set()

/**
 * The send-time stop and continue discards: remove `signals` from the process cells (standard and
 * timer), and from every secondary thread's pending set and hint. It routes nothing: it runs
 * inside a stop or a continue, and any other pending signal must wait until that is recorded.
 */
export function discardLogicalPending(
  root: OwnerRoot,
  signals: readonly number[],
  liveRows: readonly DirectoryProcess[],
): void {
  for (const row of liveRows) discardRowThreadSignals(root, row, signals)
  if (root.pendingSignals) {
    root.pendingSignals.discard(liveRows, signals)
    return
  }
  for (let i = 0; i < liveRows.length; i++) {
    for (let s = 0; s < signals.length; s++) safeClearPending(liveRows[i]!, signals[s]!)
  }
}

/**
 * Unconditionally resume a logically stopped process (`SIGCONT` generation side effect):
 * clears pending stop signals (standard and timer), clears stop state, publishes `CONTINUED`
 * and parent `CLD_CONTINUED` if previously stopped, wakes directory/parks, and re-drives TTY
 * waiters — without publishing a plain `SIGNAL_PENDING` `SIGCONT`.
 */
export function resumeLogicalStop(
  root: OwnerRoot,
  logicalPid: number,
  members?: readonly DirectoryProcess[],
  interruptedImageKeys: ReadonlySet<number> = EMPTY_IMAGE_KEYS,
): boolean {
  const liveRows =
    members && members.length > 0 ? members : directoryLogicalMembers(root.directory, logicalPid)
  discardLogicalPending(root, STOP_SIGNALS, liveRows)
  const store = root.jobControl
  const existing = store.logicalStops.get(logicalPid)
  if (existing) {
    const wasCompleted = existing.state === "stopped"
    store.logicalStops.delete(logicalPid)
    store.pendingStops.delete(logicalPid)
    publishRunState(root, logicalPid)
    const anchor = findRetainedAnchor(root.directory, logicalPid)
    safeUpdateAnchorOutcome(anchor, (outcome) => {
      if (wasCompleted) publishWaitContEvent(outcome)
      else clearWaitStopEvent(outcome)
    })
    if (wasCompleted) {
      notifyParentChildState(root, anchor, SigchldCode.CLD_CONTINUED, Signal.SIGCONT)
    }
    releaseStoppedRows(root, liveRows)
    // Permits deferred by the stop are decided now that it is over.
    root.threads?.settleLogical(logicalPid)
  }
  wakeDirectory(root.directory)
  root.ttys.onProcessContinued(logicalPid, interruptedImageKeys)
  if (!existing) return false
  store.onResume?.(logicalPid)
  return true
}

function isSecondaryImage(root: OwnerRoot, imageKey: number): boolean {
  const thread = root.threads?.image(imageKey)
  return thread !== undefined && thread.tid !== MAIN_THREAD_ID
}

/** The images of `logicalPid` with a terminal wait a `SIGCONT` handler may interrupt. */
function takeContinueWaiters(root: OwnerRoot, logicalPid: number): Set<number> {
  const waiterKeys = new Set<number>(root.ttys.parkedImageKeysForLogical(logicalPid))
  for (const key of root.ttys.takeStoppedTtyWaiters(logicalPid)) waiterKeys.add(key)
  return waiterKeys
}

/**
 * `SIGCONT` sent to one secondary thread: resume the process (`resumeLogicalStop`, which discards
 * pending stop signals from the process and every thread) without publishing `SIGCONT` to the
 * process cells. The caller has already put a caught `SIGCONT` in the thread's own set; when it
 * did, `handledImageKey` names the thread so its terminal wait returns `EINTR`.
 */
export function continueForThread(
  root: OwnerRoot,
  logicalPid: number,
  members: readonly DirectoryProcess[],
  handledImageKey: number | undefined,
): void {
  const waiterKeys = takeContinueWaiters(root, logicalPid)
  const interrupted =
    handledImageKey !== undefined && waiterKeys.has(handledImageKey)
      ? new Set([handledImageKey])
      : EMPTY_IMAGE_KEYS
  resumeLogicalStop(root, logicalPid, members, interrupted)
}

/** Deliver SIGCONT to `logicalPid`: clear pending stops, publish caught SIGCONT on the leader before clearing `jobStop`, then wake & re-drive TTY waiters. */
function deliverLogicalContinue(
  root: OwnerRoot,
  logicalPid: number,
  members: readonly DirectoryProcess[],
): LogicalJobControlDelivery {
  const pids = members.map((m) => m.pid)
  if (!members.some((m) => rowUnexited(m))) {
    return { delivered: false, stopped: false, handled: false, pids }
  }
  discardLogicalPending(root, STOP_SIGNALS, members)
  const waiterKeys = takeContinueWaiters(root, logicalPid)

  const interruptedImageKeys = new Set<number>()
  const leader = members.find((row) => row.processKind === "process")
  const action = leader !== undefined ? safePublishSignal(leader, Signal.SIGCONT) : undefined
  const handled = action === SignalAction.HANDLED
  if (handled) {
    safeNotifyHandled(root, leader!, Signal.SIGCONT)
    root.onSignalPublished?.(leader!.pid, Signal.SIGCONT)
    for (const imageKey of waiterKeys) {
      if (root.jobControl.resolveImageRow?.(imageKey)?.pid !== leader!.pid) continue
      // A handled SIGCONT the leader leaves unblocked is the main image's: a secondary's
      // terminal wait resumes.
      if (isSecondaryImage(root, imageKey)) continue
      interruptedImageKeys.add(imageKey)
    }
  } else if (leader !== undefined && action === SignalAction.BLOCKED) {
    wakeRootRowParks(root, leader.pid)
    root.onSignalPublished?.(leader.pid, Signal.SIGCONT)
  }

  resumeLogicalStop(root, logicalPid, members, interruptedImageKeys)
  return { delivered: true, stopped: false, handled, pids }
}

/** Unified owner-serialized delivery for SIGCONT (18) and stop signals (19..22) across a logical process. */
export function deliverLogicalJobControlSignal(
  root: OwnerRoot,
  logicalPid: number,
  members: readonly DirectoryProcess[],
  signal: number,
  options?: { readonly isOrphaned?: boolean; readonly force?: boolean },
): LogicalJobControlDelivery {
  checkedSignalNumber(signal)
  const liveRows =
    members.length > 0 ? members : directoryLogicalMembers(root.directory, logicalPid)
  if (liveRows.length === 0) return { delivered: false, stopped: false, handled: false, pids: [] }
  if (signal === Signal.SIGCONT) return deliverLogicalContinue(root, logicalPid, liveRows)

  const protectedInit = options?.force !== true && isProtectedInit(root, logicalPid)
  if (signal === Signal.SIGSTOP && protectedInit) {
    return { delivered: true, stopped: false, handled: false, pids: [] }
  }

  const pids = liveRows.map((m) => m.pid)
  discardLogicalPending(root, [Signal.SIGCONT], liveRows)
  const leader = liveRows.find((row) => row.processKind === "process")
  if (leader && holdStoppedDefault(root, leader, signal))
    return { delivered: true, stopped: true, handled: false, pids }
  if (signal === Signal.SIGSTOP) {
    const stopped = requestLogicalStop(root, logicalPid, Signal.SIGSTOP, liveRows)
    return { delivered: stopped, stopped, handled: false, pids }
  }

  const action = leader && safePublishSignal(leader, signal)
  if (action === SignalAction.IGNORE)
    return { delivered: true, stopped: false, handled: false, pids }
  if (leader && action === SignalAction.BLOCKED) {
    wakeRootRowParks(root, leader.pid)
    root.onSignalPublished?.(leader.pid, signal)
    return { delivered: true, stopped: false, handled: false, pids }
  }
  if (leader && action === SignalAction.HANDLED) {
    safeNotifyHandled(root, leader, signal)
    wakeDirectory(root.directory)
    root.onSignalPublished?.(leader.pid, signal)
    return { delivered: true, stopped: false, handled: true, pids: [leader.pid] }
  }
  if (protectedInit && action === SignalAction.STOP) {
    return { delivered: true, stopped: false, handled: false, pids: [] }
  }
  const mem = leader && action === SignalAction.STOP && safeRowMembership(leader)
  if (mem) {
    const orphaned =
      options?.isOrphaned ?? isOrphanedProcessGroupLive(root.directory, mem.sid, mem.pgid)
    if (orphaned) return { delivered: true, stopped: false, handled: false, pids }
    const stopped = requestLogicalStop(root, logicalPid, signal, liveRows)
    return { delivered: stopped, stopped, handled: false, pids }
  }
  return { delivered: false, stopped: false, handled: false, pids }
}

function applySigchldRowPolicy(
  row: DirectoryProcess,
  sig: number,
  baseMode: number,
  chldFlags: number,
): void {
  if (sig !== Signal.SIGCHLD) return
  controlStore(row.sigchldFlags, 0, chldFlags)
  if (baseMode !== SignalDisposition.HANDLE) atomicsStore(row.sigchldInfo, 0, NO_SIGCHLD_INFO)
}

/** Only images that share the leader's libc table can change its kernel disposition. */
export function serveGuestSignalDisposition(
  image: OwnerImage,
  signal: number,
  mode: number,
  preSwept: readonly number[] = [],
): {
  readonly result: number
  readonly fatalPids: readonly number[]
  readonly fatalSignal: number
} {
  const sig = checkedSignalNumber(signal)
  const rawChldFlags = mode & RuntimeSignalFlags.CHLD_MASK
  const baseMode = mode & ~RuntimeSignalFlags.CHLD_MASK
  if (rawChldFlags !== 0 && sig !== Signal.SIGCHLD) {
    throw new ProcessError(ProcessErrno.INVAL, "SIGCHLD flags are only valid for SIGCHLD")
  }
  const chldFlags =
    ((rawChldFlags & RuntimeSignalFlags.NOCLDSTOP) !== 0 ? SigchldFlags.NOCLDSTOP : 0) |
    ((rawChldFlags & RuntimeSignalFlags.NOCLDWAIT) !== 0 ? SigchldFlags.NOCLDWAIT : 0)
  const selfRow = directoryState(image.handle)
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  )
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  const logicalPid = selfRow.processIdentity.pid
  if (selfRow.processKind === "thread") {
    if (mode !== RuntimeSignalMode.QUERY)
      throw new ProcessError(ProcessErrno.INVAL, "a member cannot set a signal disposition")
    return {
      result: memberDisposition(image.handle, logicalPid, sig),
      fatalPids: preSwept,
      fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    }
  }
  const protectedInit = isProtectedInit(image.root, logicalPid)
  const outcome = applySignalDisposition(
    selfRow.signals.signalState,
    sig,
    baseMode,
    selfRow.signals.interrupt,
  )
  applySigchldRowPolicy(selfRow, sig, baseMode, chldFlags)
  if (outcome === SignalDispositionOutcome.FATAL && !protectedInit)
    image.root.timers?.cancelProcessTimers(logicalPid)
  else if (
    outcome !== SignalDispositionOutcome.NONE ||
    discardsEvenBlocked(selfRow.signals.signalState, sig)
  )
    image.root.pendingSignals?.dropSignals(selfRow, [sig])
  const threads = sweepThreadDispositions(image.root, selfRow, sig, protectedInit)
  // A signal that became caught may now be a secondary's, and one that stopped is no one's.
  routeProcessSignals(image.root, selfRow)
  if ((outcome === SignalDispositionOutcome.FATAL || threads.fatal) && !protectedInit) {
    return {
      result: 0,
      fatalPids: terminateForDelivery(image.root, selfRow, sig, preSwept),
      fatalSignal: sig,
    }
  }
  if ((outcome === SignalDispositionOutcome.STOP || threads.stop) && !protectedInit)
    stopForDelivery(image.root, selfRow, sig)
  return {
    result: 0,
    fatalPids: preSwept,
    fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  }
}

/** Guest forced `default_signal` for stop signals (19..22): ignores caller mask/disposition while
 * preserving POSIX orphan suppression for catchable stop signals (20..22). */
export function serveGuestDefaultStop(
  image: OwnerImage,
  signal: number,
  preSwept: readonly number[] = [],
): {
  readonly result: number
  readonly fatalPids: readonly number[]
  readonly fatalSignal: number
} {
  const sig = checkedSignalNumber(signal)
  if (
    sig !== Signal.SIGSTOP &&
    sig !== Signal.SIGTSTP &&
    sig !== Signal.SIGTTIN &&
    sig !== Signal.SIGTTOU
  ) {
    throw new ProcessError(ProcessErrno.INVAL, `not a stop signal: ${sig}`)
  }
  const selfRow = directoryState(image.handle)
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  )
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  const logicalPid = selfRow.processIdentity.pid
  if (isProtectedInit(image.root, logicalPid)) {
    return {
      result: 0,
      fatalPids: preSwept,
      fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    }
  }
  const allRows = directoryLogicalMembers(image.root.directory, logicalPid)
  discardLogicalPending(image.root, [Signal.SIGCONT], allRows)
  const sid = controlLoad(selfRow.membership, 1)
  const pgid = controlLoad(selfRow.membership, 0)
  if (sig === Signal.SIGSTOP || !isOrphanedProcessGroupLive(image.root.directory, sid, pgid)) {
    requestLogicalStop(image.root, logicalPid, sig, allRows)
  }
  return {
    result: 0,
    fatalPids: preSwept,
    fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  }
}

/** Guest `SIGNAL_MASK` serialized on the owner: mutates requesting row's mask without re-generating
 * or clearing unrelated `SIGCONT`; initiates logical stop only if an unblocked pending default stop won. */
export function serveGuestSignalMask(
  image: OwnerImage,
  how: number,
  set?: bigint,
  preSwept: readonly number[] = [],
): GuestMaskOutcome {
  const selfRow = directoryState(image.handle)
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  )
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  if (selfRow.processKind === "thread") {
    return {
      result: 0,
      previous: fixedSignalMask(how, set),
      fatalPids: preSwept,
      fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    }
  }
  if (set === undefined) {
    return {
      result: 0,
      previous: signalMask(selfRow.signals.signalState),
      fatalPids: preSwept,
      fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    }
  }
  const logicalPid = selfRow.processIdentity.pid
  const change = changeSignalMask(
    selfRow.signals.signalState,
    how,
    set,
    selfRow.signals.interrupt,
    image.root.pendingSignals?.mainPending(logicalPid),
  )
  const protectedInit = isProtectedInit(image.root, logicalPid)
  if (change.consumedQueuedSignals)
    image.root.pendingSignals?.dropSignals(selfRow, change.consumedQueuedSignals)
  if (change.fatal && !protectedInit) {
    image.root.timers?.cancelProcessTimers(logicalPid)
    const fatalPids = terminateForDelivery(image.root, selfRow, change.fatal, preSwept)
    return { result: 0, previous: change.previous, fatalPids, fatalSignal: change.fatal }
  }
  if (change.stop && !protectedInit) stopForDelivery(image.root, selfRow, change.stop)
  // What the main image blocks now goes to a secondary that does not; what it unblocks is its own.
  routeProcessSignals(image.root, selfRow)
  return {
    result: 0,
    previous: change.previous,
    fatalPids: preSwept,
    fatalSignal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  }
}

/**
 * Deliver `signal`'s new disposition to every secondary's pending set
 * (`sweepThreadDisposition`). Returns the default actions the owner runs for the process.
 */
function sweepThreadDispositions(
  root: OwnerRoot,
  row: DirectoryProcess,
  signal: number,
  protectedInit: boolean,
): ThreadDelivery {
  let fatal = 0
  let stop = 0
  const store = root.pendingSignals
  if (!store) return { fatal, stop }
  for (const thread of root.threads?.signalThreads(row.pid) ?? []) {
    const cells = row.signals.signalState
    const delivery = sweepThreadDisposition(store, thread, cells, signal, protectedInit)
    fatal ||= delivery.fatal
    stop ||= delivery.stop
  }
  return { fatal, stop }
}

/**
 * A terminating default delivered to `selfRow`'s process: it ends by `signal` on every member
 * (`claimFatalForLogical`), whatever the main image's mask. Returns the fatal pids to report.
 */
export function terminateForDelivery(
  root: OwnerRoot,
  selfRow: DirectoryProcess,
  signal: number,
  preSwept: readonly number[],
): number[] {
  const allRows = directoryLogicalMembers(root.directory, selfRow.processIdentity.pid)
  const claimed = claimFatalForLogical(root, selfRow, allRows, signal)
  wakeDirectory(root.directory)
  return Array.from(new Set(preSwept.concat(claimed)))
}

/**
 * A stopping default delivered to `selfRow`'s process: discard pending `SIGCONT` and start a
 * logical stop, which an orphaned process group suppresses for every stop but `SIGSTOP`.
 */
export function stopForDelivery(root: OwnerRoot, selfRow: DirectoryProcess, signal: number): void {
  const logicalPid = selfRow.processIdentity.pid
  const allRows = directoryLogicalMembers(root.directory, logicalPid)
  discardLogicalPending(root, [Signal.SIGCONT], allRows)
  const sid = controlLoad(selfRow.membership, 1)
  const pgid = controlLoad(selfRow.membership, 0)
  if (signal === Signal.SIGSTOP || !isOrphanedProcessGroupLive(root.directory, sid, pgid))
    requestLogicalStop(root, logicalPid, signal, allRows)
}

/**
 * End or stop `row`'s process on a default routing took for it (`OwnerRoot.runSharedDefault`),
 * and tell the page of a stop. Returns the fatal pids to report.
 */
export function runSharedDefault(
  root: OwnerRoot,
  row: DirectoryProcess,
  { signal, fate }: SharedDefaultAction,
): number[] {
  if (fate === ThreadSignalFate.TERMINATE) return terminateForDelivery(root, row, signal, [])
  stopForDelivery(root, row, signal)
  root.onSignalRouted?.(row.pid, signal)
  return []
}

function claimSiblingFatal(
  root: OwnerRoot,
  sibling: DirectoryProcess,
  code: number,
  fatalPids: number[],
): void {
  try {
    const siblingWinner = claimOutcome(sibling.signals.outcome, {
      kind: ProcessExitKind.SIGNALED,
      code,
    })
    if (siblingWinner.kind !== ProcessExitKind.SIGNALED) return
    root.pipes.revoke(sibling.pid)
    fatalPids.push(sibling.pid)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

export function claimFatalForLogical(
  root: OwnerRoot,
  selfRow: DirectoryProcess,
  allRows: readonly DirectoryProcess[],
  signal: number,
): number[] {
  const winner = claimOutcome(selfRow.signals.outcome, {
    kind: ProcessExitKind.SIGNALED,
    code: signal,
  })
  if (winner.kind !== ProcessExitKind.SIGNALED) return []
  const fatalPids = [selfRow.pid]
  root.pipes.revoke(selfRow.pid)
  for (let i = 0; i < allRows.length; i++) {
    const sibling = allRows[i]!
    if (sibling.pid !== selfRow.pid) claimSiblingFatal(root, sibling, winner.code, fatalPids)
  }
  for (const pid of fatalPids) root.threads?.settlePermits(pid)
  return fatalPids
}

const EMPTY_TTY_REPLY = new Uint8Array(0)

/** Wake `root.directory` and every registered image park word in `root` on TTY readiness change. */
export function wakeRootTtyWaiters(root: OwnerRoot | undefined): void {
  if (!root) return
  wakeDirectory(root.directory)
  if (!root.imageParks) return
  for (const parks of root.imageParks.values()) {
    for (const park of parks) wakeParkWord(park)
  }
}

/** Build the per-request TTY park context that wakes both directory and per-thread park word. */
export function createTtyParkContext(
  image: OwnerImage,
  lane: OwnerLaneView,
  id: number,
  isActive: () => boolean,
  isFaulted: () => boolean,
): TtyParkContext {
  return {
    onPark: () => {
      lane.park(id)
      wakeDirectory(image.handle.directory)
      if (image.park) wakeParkWord(image.park)
    },
    isCancelled: () => isFaulted() || !isActive() || !lane.isParked(id),
    tryClaim: () => !isFaulted() && isActive() && lane.claimParked(id),
    complete: (result, payload) => {
      if (isFaulted()) return
      lane.complete(id, result, payload ?? EMPTY_TTY_REPLY)
      wakeDirectory(image.handle.directory)
      if (image.park) wakeParkWord(image.park)
    },
  }
}
