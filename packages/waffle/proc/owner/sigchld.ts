import { controlCas, controlLoad } from "../control.js"
import {
  SigchldCode,
  SigchldFlags,
  packSigchldInfo,
  type SigchldInfo,
} from "../directory/admission.js"
import {
  collectDirectoryProcess,
  confirmDirectoryProcessWithPolicy,
  directoryLogicalMembers,
  directoryState,
  findDirectoryProcess,
  isCollectedProcess,
  wakeDirectory,
} from "../directory.js"
import { atomicsStore } from "../intrinsics.ts"
import { readOutcome, startStatus, type OutcomeWord } from "../outcome.js"
import {
  fenceSignalConfirm,
  requestSignal,
  SIGNAL_BLOCKED,
  SIGNAL_PENDING,
  SIGNAL_SEALED,
  SignalDisposition,
  unfenceSignalConfirm,
  wakeParkWord,
  type SignalRequestResult,
  SignalAction,
} from "../signals.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal, type ProcessExit } from "../types.js"
import type { OwnerRoot } from "./spawn.js"

type DirectoryProcess = ReturnType<typeof directoryState>

/** Maximum concurrent unreleased `observeStart: true` receipts per parent process. */
export const MAX_UNRELEASED_START_RECEIPTS = 4096

const DISPOSITION_MASK = 3

interface SpawnStartReceiptEntry {
  status: number | undefined
}

export type SpawnStartReceiptStore = Map<number, Map<number, SpawnStartReceiptEntry>>

export function createSpawnStartReceiptStore(): SpawnStartReceiptStore {
  return new Map()
}

/**
 * Reserve one startup receipt slot at spawn admission (`observeStart: true`).
 * Rejects with `-EAGAIN` when the parent already holds `MAX_UNRELEASED_START_RECEIPTS`
 * unreleased entries (zero lossy eviction).
 */
export function reserveSpawnStartReceipt(
  root: OwnerRoot,
  parentPid: number,
  childPid: number,
): void {
  let parentMap = root.spawnStartReceipts.get(parentPid)
  if (parentMap && parentMap.size >= MAX_UNRELEASED_START_RECEIPTS && !parentMap.has(childPid)) {
    throw new ProcessError(ProcessErrno.AGAIN, "too many unreleased spawn start receipts")
  }
  if (!parentMap) {
    parentMap = new Map()
    root.spawnStartReceipts.set(parentPid, parentMap)
  }
  parentMap.set(childPid, { status: undefined })
}

/**
 * Populate an already-reserved startup receipt when the child settles or auto-reaps.
 * Never creates a new entry if the caller already called `release_start_status` or did not
 * opt into `observeStart: true`.
 */
function recordSpawnStartReceipt(
  root: OwnerRoot,
  parentPid: number,
  childPid: number,
  outcome: OutcomeWord,
): void {
  const entry = root.spawnStartReceipts.get(parentPid)?.get(childPid)
  if (!entry || entry.status !== undefined) return
  try {
    const status = startStatus(outcome)
    if (status !== -ProcessErrno.AGAIN) entry.status = status
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/** Non-consuming read of an owner-retained startup receipt (used after child collection/auto-reap). */
export function readSpawnStartReceipt(
  root: OwnerRoot,
  parentPid: number,
  childPid: number,
): number {
  const entry = root.spawnStartReceipts.get(parentPid)?.get(childPid)
  if (!entry) return -ProcessErrno.CHILD
  return entry.status ?? -ProcessErrno.AGAIN
}

/** Release one startup receipt slot serialized on ProcessOwner; idempotent if absent. */
export function releaseSpawnStartReceipt(
  root: OwnerRoot,
  parentPid: number,
  childPid: number,
): number {
  const parentMap = root.spawnStartReceipts.get(parentPid)
  if (!parentMap) return 0
  parentMap.delete(childPid)
  if (parentMap.size === 0) root.spawnStartReceipts.delete(parentPid)
  return 0
}

/** Drop all retained startup receipts owned by `parentPid` on parent exit or exec. */
export function clearParentStartReceipts(root: OwnerRoot, parentPid: number): void {
  root.spawnStartReceipts.delete(parentPid)
}

/** Wake all per-image park words registered for `pid` on `root`. */
function wakeOwnerProcessParks(root: OwnerRoot, pid: number): void {
  const parks = root.imageParks?.get(pid)
  if (!parks) return
  for (const park of parks) wakeParkWord(park)
}

function liveDirectoryRow(root: OwnerRoot, pid: number): DirectoryProcess | undefined {
  if (pid <= 0) return undefined
  try {
    const row = findDirectoryProcess({ directory: root.directory, slot: -1, pid: 0 }, pid)
    if (!row) return undefined
    return readOutcome(row.signals.outcome) === null ? row : undefined
  } catch (error) {
    if (isCollectedProcess(error)) return undefined
    throw error
  }
}

function coalescePendingSigchld(
  root: OwnerRoot,
  target: DirectoryProcess,
  blocked: boolean,
  disposition: number,
  deferWake: boolean,
): SignalRequestResult | undefined {
  if (blocked) {
    if (!deferWake) {
      wakeDirectory(root.directory)
      wakeOwnerProcessParks(root, target.pid)
    }
    return { action: SignalAction.BLOCKED, outcome: null }
  }
  if (disposition !== SignalDisposition.HANDLE) {
    return { action: SignalAction.IGNORE, outcome: null }
  }
  try {
    controlCas(target.signals.interrupt, 0, 0, Signal.SIGCHLD)
  } catch (error) {
    if (isCollectedProcess(error)) return undefined
    throw error
  }
  if (!deferWake) {
    wakeDirectory(root.directory)
    wakeOwnerProcessParks(root, target.pid)
  }
  return { action: SignalAction.HANDLED, outcome: null }
}

/**
 * Sole ProcessOwner writer of `SIGCHLD` `SIGNAL_PENDING` and `PROCESS_SIGCHLD_INFO`.
 * Coalesces without overwriting `PROCESS_SIGCHLD_INFO` while `SIGNAL_PENDING == 1`;
 * otherwise writes `PROCESS_SIGCHLD_INFO` strictly before setting `SIGNAL_PENDING = 1`
 * and wakes both `directory.wake` and all per-image parks for `target.pid` unless `deferWake`
 * defers wakes until the caller publishes child confirmation.
 */
export function publishSigchld(
  root: OwnerRoot,
  target: DirectoryProcess,
  info: SigchldInfo,
  onPending?: () => void,
  deferWake = false,
): SignalRequestResult | undefined {
  let cell: number
  try {
    cell = controlLoad(target.signals.signalState, Signal.SIGCHLD)
  } catch (error) {
    if (isCollectedProcess(error)) return undefined
    throw error
  }
  if ((cell & SIGNAL_SEALED) !== 0) return { action: SignalAction.SETTLED, outcome: null }
  const blocked = (cell & SIGNAL_BLOCKED) !== 0
  const disposition = cell & DISPOSITION_MASK
  if ((cell & SIGNAL_PENDING) !== 0) {
    // Coalesce: never overwrite PROCESS_SIGCHLD_INFO while an earlier SIGCHLD is still pending.
    return coalescePendingSigchld(root, target, blocked, disposition, deferWake)
  }
  if (!blocked && disposition !== SignalDisposition.HANDLE) {
    return { action: SignalAction.IGNORE, outcome: null }
  }
  // Write tear-free PROCESS_SIGCHLD_INFO strictly before setting SIGNAL_PENDING = 1.
  atomicsStore(target.sigchldInfo, 0, packSigchldInfo(info))
  try {
    const result = requestSignal(target.signals, Signal.SIGCHLD)
    if (result.action === SignalAction.HANDLED || result.action === SignalAction.BLOCKED) {
      onPending?.()
    }
    if (!deferWake && result.action === SignalAction.HANDLED) {
      wakeDirectory(root.directory)
      wakeOwnerProcessParks(root, target.pid)
    } else if (!deferWake && result.action === SignalAction.BLOCKED) {
      wakeDirectory(root.directory)
      wakeOwnerProcessParks(root, target.pid)
    }
    return result
  } catch (error) {
    if (isCollectedProcess(error)) return undefined
    throw error
  }
}

/**
 * Notify parent of a completed child stop (`CLD_STOPPED`) or continue (`CLD_CONTINUED`) event.
 * Always wakes parent's `directory.wake` and parks; suppresses `SIGCHLD` if `SA_NOCLDSTOP` is set.
 */
export function notifyParentChildState(
  root: OwnerRoot,
  childRow: DirectoryProcess | undefined,
  code: typeof SigchldCode.CLD_STOPPED | typeof SigchldCode.CLD_CONTINUED,
  status: number,
): void {
  if (!childRow || childRow.parentPid <= 0) return
  const parentRow = liveDirectoryRow(root, childRow.processIdentity.parentPid)
  if (!parentRow) {
    wakeDirectory(root.directory)
    wakeOwnerProcessParks(root, childRow.parentPid)
    return
  }
  let flags: number = SigchldFlags.NONE
  try {
    flags = controlLoad(parentRow.sigchldFlags, 0)
  } catch (error) {
    if (isCollectedProcess(error)) return
    throw error
  }
  if ((flags & SigchldFlags.NOCLDSTOP) === 0) {
    publishSigchld(root, parentRow, {
      pid: childRow.processIdentity.pid,
      code,
      status,
    })
  }
  wakeDirectory(root.directory)
  wakeOwnerProcessParks(root, childRow.parentPid)
}

function exitSigchldInfo(logicalPid: number, outcome: ProcessExit): SigchldInfo | undefined {
  if (outcome.kind === ProcessExitKind.EXITED) {
    return { pid: logicalPid, code: SigchldCode.CLD_EXITED, status: outcome.code & 0xff }
  }
  if (outcome.kind === ProcessExitKind.SIGNALED) {
    return { pid: logicalPid, code: SigchldCode.CLD_KILLED, status: outcome.code & 0x7f }
  }
  return undefined
}

export interface ChildConfirmOutcome {
  readonly confirmed: boolean
  readonly autoReaped: boolean
  readonly pid: number
  readonly job: number
}

function hasOtherLiveLogicalMember(
  directory: SharedArrayBuffer,
  logicalPid: number,
  exitingPid: number,
): boolean {
  const members = directoryLogicalMembers(directory, logicalPid)
  for (let i = 0; i < members.length; i++) {
    const member = members[i]!
    if (member.pid === exitingPid) continue
    try {
      if (readOutcome(member.signals.outcome) === null) return true
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  return false
}

function childExitPolicy(root: OwnerRoot, state: DirectoryProcess, outcome: ProcessExit) {
  if (state.processKind === "thread" || outcome.kind === ProcessExitKind.START_FAILED) return
  const parent = liveDirectoryRow(root, state.processIdentity.parentPid)
  if (!parent) return
  try {
    const cell = controlLoad(parent.signals.signalState, Signal.SIGCHLD)
    const flags = controlLoad(parent.sigchldFlags, 0)
    const ignored = (cell & DISPOSITION_MASK) === SignalDisposition.IGNORE
    return {
      autoReap: ignored || (flags & SigchldFlags.NOCLDWAIT) !== 0,
      blocked: (cell & SIGNAL_BLOCKED) !== 0,
      target: ignored ? undefined : parent,
    }
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

function tryFenceSigchldConfirm(parent: DirectoryProcess): boolean {
  try {
    fenceSignalConfirm(parent.signals.signalState, Signal.SIGCHLD)
    return true
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function tryUnfenceSigchldConfirm(parent: DirectoryProcess): void {
  try {
    unfenceSignalConfirm(parent.signals.signalState, Signal.SIGCHLD, parent.signals.interrupt)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/**
 * Single serialized ProcessOwner transaction for safe child exit confirmation (S-DESIGN §4.3.2):
 * atomically checks parent's live `SIGCHLD` disposition + `PROCESS_SIGCHLD_FLAGS`, performs
 * zero-window auto-reap (never publishing `confirmed = 1`), populates any admission-reserved
 * `spawnStartReceipts` entry before retirement, emits bound `SIGCHLD`, and wakes the parent.
 */
export function serveChildConfirmed(
  root: OwnerRoot,
  slot: number,
  pid: number,
  retire = false,
  onSigchldPending?: () => void,
): ChildConfirmOutcome {
  const handle = { directory: root.directory, slot, pid }
  let state: DirectoryProcess
  try {
    state = directoryState(handle)
  } catch (error) {
    if (isCollectedProcess(error)) {
      return { confirmed: false, autoReaped: false, pid, job: 0 }
    }
    throw error
  }
  const outcome = readOutcome(state.signals.outcome)
  if (!outcome) return { confirmed: false, autoReaped: false, pid, job: state.job }

  // Exiting process no longer owns pending spawn start receipts; cancel logical timers only when
  // no surviving sibling row remains live under the same logical PID.
  clearParentStartReceipts(root, state.pid)
  if (
    root.timers &&
    !hasOtherLiveLogicalMember(root.directory, state.processIdentity.pid, state.pid)
  ) {
    root.timers.cancelProcessTimers(state.processIdentity.pid)
  }

  const policy = childExitPolicy(root, state, outcome)
  const parent = policy?.target
  let sigchldPublished = false
  let confirmFenced = false
  function emitSigchld(exit: ProcessExit, deferWake = false): void {
    const info = exitSigchldInfo(state.processIdentity.pid, exit)
    if (parent && info) publishSigchld(root, parent, info, onSigchldPending, deferWake)
    sigchldPublished = true
  }
  function emitBlockedBeforePublish(exit: ProcessExit): void {
    if (parent) confirmFenced = tryFenceSigchldConfirm(parent)
    emitSigchld(exit, true)
  }

  // Populate any admission-reserved startup receipt strictly before publishing `confirmed = 1`,
  // releasing job pending count, or auto-reaping so a concurrent Worker wait/collect can never
  // recycle the child's slot before the receipt captures its terminal startup status.
  recordSpawnStartReceipt(root, state.parentPid, state.pid, state.signals.outcome)

  let result: ReturnType<typeof confirmDirectoryProcessWithPolicy> | undefined
  try {
    // A blocked parent can poll waitid then sigpending without ever sleeping, while fencing
    // consumption and deferring park wakes until confirmation publishes so sigtimedwait cannot
    // consume SIGCHLD before waitpid can reap the child.
    result = confirmDirectoryProcessWithPolicy(handle, {
      autoReap: policy?.autoReap ?? false,
      deferWake: true,
      beforePublish: parent && policy.blocked ? emitBlockedBeforePublish : undefined,
    })
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  } finally {
    if (confirmFenced && parent) {
      tryUnfenceSigchldConfirm(parent)
      wakeOwnerProcessParks(root, parent.pid)
    }
  }
  if (!result) {
    return { confirmed: false, autoReaped: false, pid, job: state.job }
  }

  if (result.newlyConfirmed && parent && !sigchldPublished) emitSigchld(result.outcome)

  if (retire && !result.autoReaped) {
    try {
      collectDirectoryProcess(handle)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }

  wakeDirectory(root.directory)
  const wokeExecutionParent = confirmFenced && parent?.pid === state.parentPid
  if (state.parentPid > 0 && !wokeExecutionParent) wakeOwnerProcessParks(root, state.parentPid)

  return {
    confirmed: result.newlyConfirmed,
    autoReaped: result.autoReaped,
    pid: state.pid,
    job: state.job,
  }
}
