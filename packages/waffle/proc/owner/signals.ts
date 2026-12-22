import type { ContextKey } from "../../vfs/types.js"
import { EIO, ENOSYS } from "../../core/control/errno.js"
import { commitMemoryImage } from "../directory/memory-pages.js"
import { commandTransferFailed } from "../command-transfer.js"
import {
  SIGNALFD_MAX_CLAIM_BATCH,
  SignalfdSiginfoLayout,
} from "../../core/wasi/event-fd-constants.js"
import { controlLoad, controlNotify, controlStore } from "../control.js"
import {
  NO_SIGCHLD_INFO,
  SigchldCode,
  SigchldFlags,
  unpackSigchldInfo,
} from "../directory/admission.js"
import {
  directoryControls,
  directoryLogicalMembers,
  directoryProcesses,
  directoryState,
  findDirectoryJob,
  findDirectoryProcess,
  isCollectedProcess,
  isSyntheticRootRow,
  settleDirectoryJobLifetimes,
  wakeDirectory,
  type DirectoryHandle,
} from "../directory.js"
import { atomicsStore } from "../intrinsics.ts"
import { hasLiveDirectoryLeader } from "./directory-siblings.js"
import { claimOutcome, readOutcome } from "../outcome.js"
import { installExecGeneration, liveImage } from "./threads.js"
import { readArbiter, ArbiterState } from "../directory/arbiter.js"
import { OwnerPageType } from "./message-types.js"
import type { ServicePageMessage } from "./service-messages.js"
import { spawnError } from "../start-failure.js"
import { failures } from "../start-errno.js"
import {
  CATCHABLE_SIGNALS_MASK,
  checkedSignalNumber,
  claimedSignalPending,
  isCatchableSignal,
  isJobControlSignal,
  PendingSource,
  processKillPending,
  QueuedValueAction,
  requestSignal,
  resetImageSignalsWithStop,
  SIGNAL_PENDING,
  SIGNAL_SEALED,
  SignalClaim,
  SignalDisposition,
  signalMask,
  snapshotForkSignals,
  takeMaskedPendingSignalWithInfo,
  terminateSignal,
  wakeParkWord,
  type ForkSignalSnapshot,
  type SignalRequestResult,
  type SignalTransport,
  SignalAction,
} from "../signals.js"
import { ProcessExitKind, ProcessErrno, ProcessError, Signal } from "../types.js"
import type { OwnerImage, OwnerRoot } from "./spawn.js"
import {
  bootReaperPid,
  isBootAdmissionOpen,
  isBootedRoot,
  isProtectedInit,
} from "../directory/boot-state.js"
import { clearParentStartReceipts, publishSigchld } from "./sigchld.js"
import {
  isChildClaim,
  SiCode,
  type ClaimedSignalInfo,
  type ClaimedQueuedValue,
} from "./timer-codec.js"
import { holdStoppedDefault } from "./thread-signals/shared.ts"
import { hasThreadSignal } from "./thread-signals/pending.ts"
import { ProcessSet } from "./thread-signals/store.ts"
import {
  addLogicalMember,
  removeLogicalMember,
  deliverLogicalJobControlSignal,
  isLogicalProcessStopped,
  isOrphanedProcessGroupLive,
  requestLogicalStop,
} from "./stop.js"

type DirectoryProcess = ReturnType<typeof directoryState>

/** Register an owner image's per-lane socket park word for timer-free owner signal wakes (I10). */
export function addImagePark(root: OwnerRoot, pid: number, park: Int32Array): void {
  const map = root.imageParks
  if (!map) return
  let set = map.get(pid)
  if (!set) {
    set = new Set()
    map.set(pid, set)
  }
  set.add(park)
}

/** Unregister (and optionally wake) an image's park word prior to `image-settled` (I10/I13). */
export function clearImagePark(image: OwnerImage, wake: boolean): void {
  const park = image.park
  if (!park) return
  image.park = undefined
  const set = image.root.imageParks?.get(image.handle.pid)
  set?.delete(park)
  if (set && set.size === 0) image.root.imageParks?.delete(image.handle.pid)
  if (wake) wakeParkWord(park)
}

export interface OwnerSignalTarget {
  readonly slot: number
  readonly pid: number
}

export interface GuestSignalOutcome {
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
  readonly signal: number
}

/** The page's notice of `outcome` in root `root`, which it acknowledges when `ack` is set. */
export function signalNoticeMessage(
  root: number,
  outcome: GuestSignalOutcome,
  ack?: number,
): Extract<ServicePageMessage, { readonly type: typeof OwnerPageType.SIGNAL_NOTICE }> {
  return {
    type: OwnerPageType.SIGNAL_NOTICE,
    root,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
    signal: outcome.signal,
    ...(ack === undefined ? {} : { ack }),
  }
}

export interface PageSignalOutcome {
  readonly found: boolean
  readonly delivered: boolean
  readonly pids: readonly number[]
  readonly fatalPids: readonly number[]
}

export interface ExecCommitOutcome {
  readonly ok: boolean
  readonly fatal: number
  readonly errno?: number
}

const fail = (errno: number, message: string) => new ProcessError(errno, message)

/** The park of the process's main image, whose front-end takes the process's signals. */
function primaryPark(root: OwnerRoot, pid: number): Int32Array | undefined {
  const main = root.threads?.mainImage(pid)?.park
  if (main) return main
  const parks = root.imageParks?.get(pid)
  if (!parks || parks.size === 0) return undefined
  return parks.values().next().value
}

function transportWithPark(
  root: OwnerRoot,
  target: DirectoryProcess,
): { readonly transport: SignalTransport; readonly primary: Int32Array | undefined } {
  const primary = primaryPark(root, target.pid)
  return {
    transport: primary ? { ...target.signals, park: primary } : target.signals,
    primary,
  }
}

function wakeRootParks(root: OwnerRoot, pid: number, skip?: Int32Array): void {
  const parks = root.imageParks?.get(pid)
  if (!parks) return
  for (const park of parks) {
    if (park !== skip) wakeParkWord(park)
  }
}

/** Sweep caller-fatal jobs in `root`, revoking pipe holds for any newly killed members. */
function sweepRoot(root: OwnerRoot): number[] {
  const swept: number[] = []
  settleDirectoryJobLifetimes(root.directory, swept)
  for (const pid of swept) {
    root.pipes.revoke(pid)
    wakeRootParks(root, pid)
  }
  return swept
}

/**
 * The requesting image's row, provided the image has neither retired nor announced its exit and is
 * still its epoch's.
 */
function currentCallerRow(image: OwnerImage): DirectoryProcess {
  if (!liveImage(image)) throw fail(ProcessErrno.SRCH, "signaling image has retired or exited")
  const state = directoryState(image.handle)
  if (controlLoad(state.imageAdmission) !== image.generation)
    throw fail(ProcessErrno.SRCH, "signaling image is no longer current")
  return state
}

function checkCallerAlive(image: OwnerImage, state: DirectoryProcess): void {
  if (readOutcome(state.signals.outcome)) throw fail(ProcessErrno.SRCH, "process has exited")
  if (commandTransferFailed(image.commandTransfer))
    throw fail(ProcessErrno.SRCH, "command transfer cleanup failed")
}

/** Verify the requesting image is still current and alive after sweeping closing jobs. */
export function checkSignalCaller(image: OwnerImage): number[] {
  const state = currentCallerRow(image)
  const swept = sweepRoot(image.root)
  checkCallerAlive(image, state)
  return swept
}

/**
 * Verify the requesting image is still current and alive without sweeping closing jobs, for a
 * request that reads or changes only the image's own state.
 */
export function checkImageCaller(image: OwnerImage): void {
  checkCallerAlive(image, currentCallerRow(image))
}

/**
 * Signal claim for an owner image: only the leader's main image claims catchable signals;
 * shared secondaries observe process-wide kills/stops only, and own-memory members take none.
 */
export function imageSignalClaim(
  image: Pick<OwnerImage, "key" | "holder">,
  row: Pick<DirectoryProcess, "pid" | "processIdentity">,
): SignalClaim {
  if (row.processIdentity.pid !== row.pid) return SignalClaim.MEMBER
  return image.holder === image.key ? SignalClaim.MAIN : SignalClaim.PROCESS_WIDE
}

/**
 * Whether `caller` is interrupted for a fork transition: always on job stop or process kill,
 * and on catchable signals only when the caller claims them and has not deferred them.
 */
export function forkCallerInterrupted(
  caller: Pick<OwnerImage, "key" | "holder" | "root" | "threadSignals">,
  row: DirectoryProcess,
  signalsDeferred = false,
): boolean {
  if (isLogicalProcessStopped(caller.root, row.pid)) return true
  if (signalsDeferred) return processKillPending(row.signals)
  if (hasThreadSignal(caller.threadSignals)) return true
  return claimedSignalPending(imageSignalClaim(caller, row), row.signals)
}

function forkCallerMask(
  caller: Pick<OwnerImage, "key" | "holder" | "threadSignals">,
  row: DirectoryProcess,
): bigint {
  if (caller.threadSignals) return caller.threadSignals.mask
  if (caller.key !== caller.holder || row.processKind === "thread") return CATCHABLE_SIGNALS_MASK
  return signalMask(row.signals.signalState)
}

/**
 * Capture process dispositions, `SIGCHLD` flags, and the calling thread's logical signal mask
 * at a fenced fork cut (preserving a shared secondary's own mask when it differs from main's).
 */
export function captureForkSignalSnapshot(
  caller: Pick<OwnerImage, "key" | "holder" | "handle" | "threadSignals">,
): ForkSignalSnapshot {
  const row = directoryState(caller.handle)
  return snapshotForkSignals(
    row.signals.signalState,
    forkCallerMask(caller, row),
    controlLoad(row.sigchldFlags),
  )
}

function findLiveTarget(handle: DirectoryHandle, pid: number): DirectoryProcess {
  try {
    const state = findDirectoryProcess(handle, pid)
    if (state && controlLoad(state.jobPending, 0) >= 0) return state
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
  throw fail(ProcessErrno.SRCH, `unknown process ${pid}`)
}

function findProcessInRoot(root: OwnerRoot, pid: number): DirectoryProcess | undefined {
  for (const state of directoryProcesses(root.directory)) if (state.pid === pid) return state
  return undefined
}

function resolveCapturedTargets(
  root: OwnerRoot,
  targets: readonly OwnerSignalTarget[],
): DirectoryProcess[] {
  const resolved: DirectoryProcess[] = []
  for (const target of targets) {
    const state = loadCapturedTarget(root.directory, target)
    if (state) resolved.push(state)
  }
  return resolved
}

function loadCapturedTarget(
  directory: SharedArrayBuffer,
  target: OwnerSignalTarget,
): DirectoryProcess | undefined {
  try {
    const state = directoryState({ directory, slot: target.slot, pid: target.pid })
    return readOutcome(state.signals.outcome) === null ? state : undefined
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

export interface LogicalGroupTarget {
  readonly primary: DirectoryProcess
  readonly members: readonly DirectoryProcess[]
}

const DISPOSITION_MASK = 3

function isInitSignalIgnored(
  root: OwnerRoot,
  target: DirectoryProcess,
  signal: number,
  force: boolean,
): boolean {
  if (force || !isProtectedInit(root, target.processIdentity.pid)) return false
  if (signal === Signal.SIGKILL || signal === Signal.SIGSTOP) return true
  if (signal === Signal.SIGCHLD) return false
  try {
    const cell = controlLoad(target.signals.signalState, signal)
    if ((cell & SIGNAL_SEALED) !== 0) return false
    return (cell & DISPOSITION_MASK) === SignalDisposition.DEFAULT
  } catch (error) {
    if (isCollectedProcess(error)) return false
    throw error
  }
}

function deliverOne(
  root: OwnerRoot,
  target: DirectoryProcess,
  signal: number,
  collective: boolean,
  localSignal: boolean,
  senderLogicalPid = 0,
  force = false,
): SignalRequestResult | undefined {
  if (isInitSignalIgnored(root, target, signal, force)) {
    return { action: SignalAction.IGNORE, outcome: null }
  }
  if (signal === Signal.SIGCHLD) {
    return publishSigchld(root, target, {
      pid: senderLogicalPid,
      code: SigchldCode.SI_USER,
      status: 0,
    })
  }
  const { transport, primary } = transportWithPark(root, target)
  try {
    if (holdStoppedDefault(root, target, signal)) {
      root.onSignalPublished?.(target.pid, signal)
      return { action: SignalAction.BLOCKED, outcome: null }
    }
    const result = requestSignal(transport, signal, localSignal)
    if (
      result.action === SignalAction.DEFAULT ||
      result.action === SignalAction.HANDLED ||
      result.action === SignalAction.BLOCKED
    ) {
      wakeRootParks(root, target.pid, primary)
      if (result.action !== SignalAction.DEFAULT) {
        root.onSignalPublished?.(target.pid, signal)
      }
    }
    return result
  } catch (error) {
    if (!collective || !isCollectedProcess(error)) throw error
    return undefined
  }
}

function terminateMember(root: OwnerRoot, target: DirectoryProcess, signal: number): boolean {
  const { transport, primary } = transportWithPark(root, target)
  try {
    const terminated = terminateSignal(transport, signal)
    if (terminated) wakeRootParks(root, target.pid, primary)
    return terminated || isFatalTarget(target, true)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function terminateLogicalSiblings(
  root: OwnerRoot,
  members: readonly DirectoryProcess[],
  primaryPid: number,
  signal: number,
  pids: number[],
  fatalSet: Set<number>,
): void {
  for (const member of members) {
    if (member.pid === primaryPid) continue
    if (!terminateMember(root, member, signal)) continue
    fatalSet.add(member.pid)
    if (!pids.includes(member.pid)) pids.push(member.pid)
  }
}

function isFatalTarget(target: DirectoryProcess, collective: boolean): boolean {
  try {
    return readOutcome(target.signals.outcome)?.kind === ProcessExitKind.SIGNALED
  } catch (error) {
    if (!collective || !isCollectedProcess(error)) throw error
    return false
  }
}

function finalizeJobControlDelivery(
  root: OwnerRoot,
  pidSet: Set<number>,
  preSwept: readonly number[],
): { readonly pids: number[]; readonly fatalPids: number[] } {
  const postSwept = sweepRoot(root)
  const fatalSet = new Set<number>(preSwept)
  for (const pid of postSwept) fatalSet.add(pid)
  const fatalPids = Array.from(fatalSet)
  for (const pid of fatalPids) {
    root.pipes.revoke(pid)
    pidSet.add(pid)
  }
  wakeDirectory(root.directory)
  return { pids: Array.from(pidSet), fatalPids }
}

function deliverJobControlTargets(
  root: OwnerRoot,
  targets: readonly DirectoryProcess[],
  signal: number,
  preSwept: readonly number[],
  force = false,
): GuestSignalOutcome & { readonly delivered: boolean } {
  const seen = new Set<number>()
  const pidSet = new Set<number>()
  let delivered = false
  for (const target of targets) {
    const logicalPid = target.processIdentity.pid
    if (seen.has(logicalPid)) continue
    seen.add(logicalPid)
    const members = directoryLogicalMembers(root.directory, logicalPid)
    const result = deliverLogicalJobControlSignal(
      root,
      logicalPid,
      members,
      signal,
      force ? { force: true } : undefined,
    )
    if (result.delivered) delivered = true
    for (const pid of result.pids) pidSet.add(pid)
  }
  const { pids, fatalPids } = finalizeJobControlDelivery(root, pidSet, preSwept)
  return { delivered, pids, fatalPids, signal }
}

function deliverOwnerTargets(
  root: OwnerRoot,
  selected: readonly DirectoryProcess[],
  signal: number,
  collective: boolean,
  preSwept: readonly number[],
  senderLogicalPid = 0,
  force = false,
): GuestSignalOutcome & { readonly delivered: boolean } {
  // A directed catchable signal has no recipient on a member. Collective job control
  // still stops and resumes every execution row, even after the leader exits.
  const jobControl = isJobControlSignal(signal)
  const leadersOnly = isCatchableSignal(signal) && !(collective && jobControl)
  const targets =
    leadersOnly && selected.some((row) => row.processKind === "thread")
      ? selected.filter((row) => row.processKind === "process")
      : selected
  if (jobControl) return deliverJobControlTargets(root, targets, signal, preSwept, force)
  const pids: number[] = []
  const localTargets = new Set<number>()
  let delivered = false
  for (const target of targets) {
    const localSignal =
      !collective &&
      target.processKind === "thread" &&
      hasLiveDirectoryLeader(root.directory, target.processIdentity.pid, target.pid)
    if (localSignal) localTargets.add(target.pid)
    const result = deliverOne(
      root,
      target,
      signal,
      collective,
      localSignal,
      senderLogicalPid,
      force,
    )
    if (!isInitSignalIgnored(root, target, signal, force)) pids.push(target.pid)
    if (result && result.action !== SignalAction.SETTLED) delivered = true
  }
  const settled = settleOwnerDelivery(
    root,
    targets,
    signal,
    collective,
    preSwept,
    pids,
    localTargets,
  )
  return { ...settled, delivered }
}

/** After one delivery: sweep and revoke what it killed, report every touched pid, wake waiters. */
function settleOwnerDelivery(
  root: OwnerRoot,
  targets: readonly DirectoryProcess[],
  signal: number,
  collective: boolean,
  preSwept: readonly number[],
  pids: number[],
  localTargets: ReadonlySet<number>,
): GuestSignalOutcome {
  const postSwept = sweepRoot(root)
  const fatalSet = new Set<number>(preSwept)
  for (const target of targets) {
    if (!isFatalTarget(target, collective)) continue
    fatalSet.add(target.pid)
    if (!localTargets.has(target.pid)) {
      root.timers?.cancelProcessTimers(target.processIdentity.pid)
    }
  }
  for (const pid of postSwept) fatalSet.add(pid)
  const fatalPids = Array.from(fatalSet)
  for (const pid of fatalPids) root.pipes.revoke(pid)
  for (const pid of fatalPids) if (!pids.includes(pid)) pids.push(pid)
  wakeDirectory(root.directory)
  return { pids, fatalPids, signal }
}

/**
 * Process delivery to the caller's own row with the siginfo `sent`: `thread_kill` to the main
 * image, and `SIGKILL` or `SIGSTOP` to any thread of the process.
 */
export function deliverToCallerRow(
  image: OwnerImage,
  row: DirectoryProcess,
  signal: number,
  sent: ClaimedQueuedValue,
  preSwept: readonly number[],
): GuestSignalOutcome {
  return deliverWithSiginfo(image.root, row, ProcessSet.MAIN, signal, sent, preSwept)
}

/**
 * Keep a job-control `signal` sent to the caller's main image pending there with the siginfo
 * `sent`, which no secondary takes. The caller has applied its send-time effects. `REFUSED`
 * means the main image's cell does not keep it, caught or blocked, and it takes `kill`'s path.
 */
export function queueJobControlForMain(
  image: OwnerImage,
  row: DirectoryProcess,
  signal: number,
  sent: ClaimedQueuedValue,
): QueuedValueAction {
  return publishSignalValue(image.root, row, ProcessSet.MAIN, signal, sent)
}

/**
 * Deliver `signal` to one process with the siginfo `sent` names, kept in the process's `set` where
 * `queueSignalValue` keeps it; every other delivery takes `kill`'s path and reads `SI_USER`.
 */
function deliverWithSiginfo(
  root: OwnerRoot,
  target: DirectoryProcess,
  set: ProcessSet,
  signal: number,
  sent: ClaimedQueuedValue,
  preSwept: readonly number[],
): GuestSignalOutcome {
  if (!queueSignalValue(root, target, set, signal, sent))
    return deliverOwnerTargets(root, [target], signal, false, preSwept, sent.pid)
  return settleOwnerDelivery(root, [target], signal, false, preSwept, [target.pid], new Set())
}

function deliverLogicalTarget(
  root: OwnerRoot,
  target: LogicalGroupTarget,
  signal: number,
  pids: number[],
  fatalSet: Set<number>,
  senderLogicalPid = 0,
  force = false,
): boolean {
  const leader = target.primary
  if (leader.processKind === "thread") return false
  if (isInitSignalIgnored(root, leader, signal, force)) return true
  const result = deliverOne(root, leader, signal, true, false, senderLogicalPid, force)
  pids.push(leader.pid)
  if (!result || result.action === SignalAction.SETTLED) return false
  if (result.action === SignalAction.DEFAULT && result.outcome?.kind === ProcessExitKind.SIGNALED) {
    fatalSet.add(leader.pid)
    root.timers?.cancelProcessTimers(leader.processIdentity.pid)
    terminateLogicalSiblings(root, target.members, leader.pid, result.outcome.code, pids, fatalSet)
  }
  return true
}

export interface GroupSignalDeliveryOptions {
  readonly callerLogicalPid?: number
  readonly isOrphaned?: boolean
  readonly force?: boolean
}

export interface GroupSignalDeliveryOutcome extends GuestSignalOutcome {
  readonly delivered: boolean
  readonly callerStopped: boolean
  readonly callerHandled: boolean
}

function deliverOwnerGroupJobControl(
  root: OwnerRoot,
  targets: readonly LogicalGroupTarget[],
  signal: number,
  preSwept: readonly number[],
  options?: GroupSignalDeliveryOptions,
): GroupSignalDeliveryOutcome {
  const pidSet = new Set<number>()
  let delivered = false
  let callerStopped = false
  let callerHandled = false
  for (const target of targets) {
    const logicalPid = target.primary.processIdentity.pid
    const isCaller = options?.callerLogicalPid === logicalPid
    const result = deliverLogicalJobControlSignal(root, logicalPid, target.members, signal, options)
    if (result.delivered) delivered = true
    if (isCaller) {
      callerStopped = result.stopped
      callerHandled = result.handled
    }
    for (const pid of result.pids) pidSet.add(pid)
  }
  const { pids, fatalPids } = finalizeJobControlDelivery(root, pidSet, preSwept)
  return { delivered, pids, fatalPids, signal, callerStopped, callerHandled }
}

/**
 * Group signal delivery: SIGKILL retires every execution row of every targeted logical process;
 * job-control signals (18..22) route through `deliverLogicalJobControlSignal`; other catchable
 * signals deliver once to each logical process's leader. When that delivery
 * claims a fatal signaled outcome, retire every remaining unexited execution row of that logical
 * process too (including reserved or running typed threads in independent jobs).
 */
export function deliverOwnerGroupTargets(
  root: OwnerRoot,
  targets: readonly LogicalGroupTarget[],
  signal: number,
  preSwept: readonly number[],
  options?: GroupSignalDeliveryOptions,
): GroupSignalDeliveryOutcome {
  const force = options?.force === true
  if (signal === Signal.SIGKILL) {
    const killTargets = force
      ? targets
      : targets.filter((target) => !isProtectedInit(root, target.primary.processIdentity.pid))
    const ignoredInit = killTargets.length < targets.length
    const allMembers = killTargets.flatMap((target) => target.members)
    const outcome = deliverOwnerTargets(root, allMembers, Signal.SIGKILL, true, preSwept, 0, force)
    return {
      ...outcome,
      delivered: outcome.delivered || ignoredInit,
      callerStopped: false,
      callerHandled: false,
    }
  }
  if (isJobControlSignal(signal)) {
    return deliverOwnerGroupJobControl(root, targets, signal, preSwept, options)
  }
  const pids: number[] = []
  const fatalSet = new Set<number>(preSwept)
  let delivered = false
  const senderLogicalPid = options?.callerLogicalPid ?? 0
  for (const target of targets) {
    if (deliverLogicalTarget(root, target, signal, pids, fatalSet, senderLogicalPid, force))
      delivered = true
  }
  const postSwept = sweepRoot(root)
  for (const target of targets)
    for (const member of target.members) if (isFatalTarget(member, true)) fatalSet.add(member.pid)
  for (const pid of postSwept) fatalSet.add(pid)
  const fatalPids = Array.from(fatalSet)
  for (const pid of fatalPids) root.pipes.revoke(pid)
  for (const pid of fatalPids) if (!pids.includes(pid)) pids.push(pid)
  wakeDirectory(root.directory)
  return { delivered, pids, fatalPids, signal, callerStopped: false, callerHandled: false }
}

function collectBroadcastTargets(root: OwnerRoot, callerLogicalPid: number): LogicalGroupTarget[] {
  const reaperPid = bootReaperPid(root)
  const byLogical = new Map<number, DirectoryProcess[]>()
  for (const row of directoryProcesses(root.directory)) {
    if (isSyntheticRootRow(root.directory, row)) continue
    const logicalPid = row.processIdentity.pid
    if (logicalPid === reaperPid || logicalPid === callerLogicalPid) continue
    try {
      if (readOutcome(row.signals.outcome) !== null) continue
    } catch (error) {
      if (isCollectedProcess(error)) continue
      throw error
    }
    const members = byLogical.get(logicalPid)
    if (members) members.push(row)
    else byLogical.set(logicalPid, [row])
  }
  const targets: LogicalGroupTarget[] = []
  for (const members of byLogical.values()) {
    const primary = members.find((row) => row.processKind === "process") ?? members[0]!
    targets.push({ primary, members })
  }
  return targets
}

function serveGuestKillBroadcast(
  image: OwnerImage,
  signal: number,
  preSwept: readonly number[],
): GuestSignalOutcome {
  if (!isBootedRoot(image.root)) {
    throw fail(ENOSYS, "broadcast kill(-1) requires a booted process tree")
  }
  const callerLogicalPid = directoryState(image.handle).processIdentity.pid
  const targets = collectBroadcastTargets(image.root, callerLogicalPid)
  if (targets.length === 0) throw fail(ProcessErrno.SRCH, "no eligible processes to signal")
  if (signal === 0) {
    return {
      pids: preSwept,
      fatalPids: preSwept,
      signal: preSwept.length > 0 ? Signal.SIGKILL : 0,
    }
  }
  return deliverOwnerGroupTargets(image.root, targets, signal, preSwept, { callerLogicalPid })
}

/**
 * The process a guest `kill` or `sigqueue` names, provided the caller may signal it: anyone in a
 * booted tree, otherwise only the caller itself and the processes it controls.
 */
function guestSignalTarget(image: OwnerImage, pid: number): DirectoryProcess {
  const target = findLiveTarget(image.handle, pid)
  if (isBootedRoot(image.root)) return target
  const allowed = directoryControls(
    image.root.directory,
    () => {
      controlLoad(target.controlParent)
      return target.pid
    },
    image.handle.pid,
  )
  if (!allowed) throw fail(ProcessErrno.PERM, "process is outside the caller's ancestry")
  return target
}

/** A signal 0 probe changes nothing; it reports only what the caller's sweep killed. */
function probeOutcome(preSwept: readonly number[]): GuestSignalOutcome {
  return {
    pids: preSwept,
    fatalPids: preSwept,
    signal: preSwept.length > 0 ? Signal.SIGKILL : 0,
  }
}

/** Guest `kill(pid, sig)` serialized on the process owner (including boot-mode `pid === -1`). */
export function serveGuestKillPid(
  image: OwnerImage,
  pid: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image)
  const sig = signal === 0 ? 0 : checkedSignalNumber(signal)
  if (pid === -1) return serveGuestKillBroadcast(image, sig, preSwept)
  const target = guestSignalTarget(image, pid)
  if (sig === 0) return probeOutcome(preSwept)
  const senderLogicalPid = directoryState(image.handle).processIdentity.pid
  return deliverOwnerTargets(image.root, [target], sig, false, preSwept, senderLogicalPid)
}

/**
 * Guest `sigqueue(pid, sig, value)` serialized on the process owner, with `kill`'s authority. It
 * names one process: `pid <= 0` fails `ESRCH`, as Linux `rt_sigqueueinfo` does. The owner names
 * the sender; only the value comes from the caller.
 */
export function serveGuestSigqueue(
  image: OwnerImage,
  pid: number,
  signal: number,
  value: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image)
  if (pid <= 0) throw fail(ProcessErrno.SRCH, "sigqueue names one process")
  const sig = signal === 0 ? 0 : checkedSignalNumber(signal)
  const target = guestSignalTarget(image, pid)
  if (sig === 0) return probeOutcome(preSwept)
  const sender = directoryState(image.handle).processIdentity.pid
  const queued: ClaimedQueuedValue = {
    code: SiCode.SI_QUEUE,
    pid: sender,
    uid: image.caller.uid,
    value,
  }
  return deliverWithSiginfo(image.root, target, ProcessSet.SHARED, sig, queued, preSwept)
}

/**
 * Keep a sender's siginfo (`sigqueue`'s value, `tgkill`'s sender) with its pending signal where
 * the target keeps it pending: blocked or handled. False leaves the delivery to `kill`'s path:
 * job-control signals, whose send-time effects that path applies, and whatever
 * `publishSignalValue` refuses. A signal already pending in `set` keeps its first delivery.
 */
function queueSignalValue(
  root: OwnerRoot,
  target: DirectoryProcess,
  set: ProcessSet,
  signal: number,
  value: ClaimedQueuedValue,
): boolean {
  if (isJobControlSignal(signal)) return false
  return publishSignalValue(root, target, set, signal, value) !== QueuedValueAction.REFUSED
}

/**
 * Publish `signal` with `value` as its siginfo in `set` where the target keeps it pending. Refused:
 * uncatchable signals, default actions, ignored signals, threads, exited targets, and roots
 * without a store.
 */
function publishSignalValue(
  root: OwnerRoot,
  target: DirectoryProcess,
  set: ProcessSet,
  signal: number,
  value: ClaimedQueuedValue,
): QueuedValueAction {
  const store = root.pendingSignals
  if (!store || target.processKind === "thread") return QueuedValueAction.REFUSED
  if (!isCatchableSignal(signal)) return QueuedValueAction.REFUSED
  if (isInitSignalIgnored(root, target, signal, false)) return QueuedValueAction.REFUSED
  if (readOutcome(target.signals.outcome) !== null) return QueuedValueAction.REFUSED
  const action = store.publishValue(target, set, signal, value)
  if (action === QueuedValueAction.REFUSED || action === QueuedValueAction.PENDING) return action
  if (action === QueuedValueAction.HANDLED) controlNotify(target.signals.interrupt, 0)
  wakeRootParks(root, target.pid)
  root.onSignalPublished?.(target.pid, signal)
  return action
}

/** Guest `killJob(job, sig)` (including SIGKILL) serialized on the process owner. */
export function serveGuestKillJob(
  image: OwnerImage,
  job: number,
  signal: number,
): GuestSignalOutcome {
  const preSwept = checkSignalCaller(image)
  const sig = checkedSignalNumber(signal)
  const group = findDirectoryJob(image.root.directory, job)
  if (!group)
    throw fail(
      image.root.identities.hasJob(job) ? ProcessErrno.CHILD : ProcessErrno.SRCH,
      `unknown or collected job ${job}`,
    )
  assertJobControl(image, group.controlParent, job)
  const targets: DirectoryProcess[] = []
  for (const state of directoryProcesses(image.root.directory))
    if (state.job === job) targets.push(state)
  const senderLogicalPid = directoryState(image.handle).processIdentity.pid
  return deliverOwnerTargets(image.root, targets, sig, true, preSwept, senderLogicalPid)
}

function assertJobControl(
  image: OwnerImage,
  controlParent: DirectoryProcess["controlParent"],
  job: number,
): void {
  try {
    const owns =
      directoryControls(image.root.directory, () => controlLoad(controlParent), image.handle.pid) &&
      directoryControls(
        image.root.directory,
        () => controlLoad(controlParent),
        image.handle.pid,
        true,
      )
    if (!owns) throw fail(ProcessErrno.PERM, "job is not owned by the caller")
  } catch (error) {
    if (isCollectedProcess(error)) throw fail(ProcessErrno.CHILD, `job ${job} has been collected`)
    throw error
  }
}

/** Page PID signal serialized on the process owner. */
export function servePageSignalPid(
  root: OwnerRoot,
  pid: number,
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal)
  const preSwept = sweepRoot(root)
  const target = findProcessInRoot(root, pid)
  if (!target) {
    if (preSwept.length) wakeDirectory(root.directory)
    return { found: false, delivered: false, pids: preSwept, fatalPids: preSwept }
  }
  const outcome = deliverOwnerTargets(root, [target], sig, false, preSwept)
  return {
    found: true,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  }
}

/** Page job signal (including SIGKILL) serialized on the process owner. */
export function servePageSignalJob(
  root: OwnerRoot,
  job: number,
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal)
  const preSwept = sweepRoot(root)
  const targets: DirectoryProcess[] = []
  for (const state of directoryProcesses(root.directory)) if (state.job === job) targets.push(state)
  const outcome = deliverOwnerTargets(root, targets, sig, true, preSwept)
  return {
    found: targets.length > 0,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  }
}

/** Page captured-target fanout (e.g. terminal SIGWINCH) serialized on the process owner. */
export function servePageSignalTargets(
  root: OwnerRoot,
  targets: readonly OwnerSignalTarget[],
  signal: number,
): PageSignalOutcome {
  const sig = checkedSignalNumber(signal)
  const preSwept = sweepRoot(root)
  const resolved = resolveCapturedTargets(root, targets)
  const outcome = deliverOwnerTargets(root, resolved, sig, true, preSwept)
  return {
    found: resolved.length > 0,
    delivered: outcome.delivered,
    pids: outcome.pids,
    fatalPids: outcome.fatalPids,
  }
}

/**
 * Irrevocable exec-commit turn serialized on the process owner: verifies the fenced generation,
 * resets handled signals in ascending order while preserving blocked pending deliveries, and
 * immediately claims the fatal outcome for the lowest unblocked pending terminating signal.
 */
export function serveExecCommit(
  root: OwnerRoot,
  slot: number,
  pid: number,
  generation: number,
  contextKey: ContextKey,
  guest: boolean,
): ExecCommitOutcome {
  const preSwept = sweepRoot(root)
  if (!isBootAdmissionOpen(root)) {
    if (preSwept.length) wakeDirectory(root.directory)
    return { ok: false, fatal: 0, errno: ProcessErrno.AGAIN }
  }
  let state: DirectoryProcess
  try {
    state = directoryState({ directory: root.directory, slot, pid })
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    if (preSwept.length) wakeDirectory(root.directory)
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  }
  if (
    controlLoad(state.imageAdmission) !== -generation ||
    readArbiter(state.signals.arbiter).kind !== ArbiterState.EXECING ||
    root.threads?.epochLive(pid, generation) ||
    readOutcome(state.signals.outcome)
  ) {
    if (preSwept.length) wakeDirectory(root.directory)
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  }
  const logicalPid = state.processIdentity.pid
  const protectedInit = isProtectedInit(root, logicalPid)
  root.timers?.clearPosixTimersOnExec(logicalPid)
  root.pendingSignals?.demoteForExec(state)
  const { transport, primary } = transportWithPark(root, state)
  const { fatal, stop } = resetImageSignalsWithStop(
    state.signals.signalState,
    state.signals.interrupt,
    protectedInit ? undefined : transport,
  )
  controlStore(state.sigchldFlags, 0, SigchldFlags.NONE)
  if ((controlLoad(state.signals.signalState, Signal.SIGCHLD) & SIGNAL_PENDING) === 0) {
    atomicsStore(state.sigchldInfo, 0, NO_SIGCHLD_INFO)
  }
  clearParentStartReceipts(root, state.pid)
  controlStore(state.execCommitted, 0, 1)
  commitMemoryImage({ directory: root.directory, slot, pid }, generation)
  // Bind the successor directly now that the filesystem has retired its predecessor.
  controlStore(state.context, 0, contextKey)
  if (state.signals.jobStopAck) controlStore(state.signals.jobStopAck, 0, 0)
  const rebindFatal = root.timers?.rebindRealTimerOnExec(logicalPid, state) ?? 0
  const execFatal = protectedInit ? 0 : fatal || rebindFatal
  if (execFatal) {
    root.timers?.cancelProcessTimers(logicalPid)
    wakeRootParks(root, pid, primary)
    root.pipes.revoke(pid)
    sweepRoot(root)
    wakeDirectory(root.directory)
    return { ok: true, fatal: execFatal }
  }
  addLogicalMember(root, logicalPid, slot, pid, generation + 1, state)
  removeLogicalMember(root, logicalPid, pid, generation)
  // A page command or host adapter has no Worker permit. A guest remains fenced until
  // registerMain installs generation + 1 and decides its permit, including job-stop deferral.
  if (!guest && !installExecGeneration(state, generation + 1))
    return { ok: false, fatal: 0, errno: ProcessErrno.SRCH }
  if (stop && !protectedInit) {
    const sid = controlLoad(state.membership, 1)
    const pgid = controlLoad(state.membership, 0)
    if (stop === Signal.SIGSTOP || !isOrphanedProcessGroupLive(root.directory, sid, pgid)) {
      requestLogicalStop(root, logicalPid, stop)
    }
  }
  wakeDirectory(root.directory)
  return { ok: true, fatal: 0 }
}

/** Adopt pending TTY transfer ids for an admitted image, failing its outcome on refusal. */
export function adoptImageTtyTransfers(
  root: OwnerRoot,
  image: OwnerImage,
  transferIds: readonly number[],
): boolean {
  try {
    for (const transferId of transferIds) root.ttys.adoptTransfer(image.holder, transferId)
    return true
  } catch {
    root.ttys.retireImage(image.key)
    for (const transferId of transferIds) root.ttys.releaseTransfer(transferId)
    failRejectedImage(image)
    return false
  }
}

function failRejectedImage(image: OwnerImage): void {
  image.retired = true
  clearImagePark(image, true)
  try {
    const outcome = directoryState(image.handle).signals.outcome
    try {
      claimOutcome(
        outcome,
        { kind: ProcessExitKind.START_FAILED, code: failures.EIO.code },
        undefined,
        "TTY transfer adoption failed",
      )
    } catch {
      claimOutcome(outcome, { kind: ProcessExitKind.SIGNALED, code: Signal.SIGKILL })
    }
    wakeDirectory(image.handle.directory)
  } catch {
    /* Process row already collected or invalid. */
  }
}

const EMPTY_SIGNALFD_REPLY = new Uint8Array(0)

interface SignalfdRecord {
  readonly signo: number
  readonly code: number
  readonly pid?: number
  readonly uid?: number
  readonly status?: number
  readonly tid?: number
  readonly overrun?: number
  readonly sivalLo?: number
  readonly sivalHi?: number
}

/** Per-owner registry mapping `signalfd` `CanonicalOfd.id` to its committed 64-bit signal mask. */
export class SignalfdMaskStore {
  private readonly masks = new Map<bigint, bigint>()

  set(ofdId: bigint, mask: bigint): void {
    this.masks.set(ofdId, mask)
  }

  get(ofdId: bigint): bigint | undefined {
    return this.masks.get(ofdId)
  }

  delete(ofdId: bigint): void {
    this.masks.delete(ofdId)
  }
}

function encodeSignalfdSiginfo(view: DataView, byteOffset: number, record: SignalfdRecord): void {
  view.setUint32(byteOffset + SignalfdSiginfoLayout.SIGNO, record.signo >>> 0, true)
  view.setInt32(byteOffset + SignalfdSiginfoLayout.CODE, record.code | 0, true)
  if (record.pid !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.PID, record.pid >>> 0, true)
  }
  if (record.uid !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.UID, record.uid >>> 0, true)
  }
  if (record.tid !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.TID, record.tid >>> 0, true)
  }
  if (record.overrun !== undefined) {
    view.setUint32(byteOffset + SignalfdSiginfoLayout.OVERRUN, record.overrun >>> 0, true)
  }
  if (record.status !== undefined) {
    view.setInt32(byteOffset + SignalfdSiginfoLayout.STATUS, record.status | 0, true)
  }
  if (record.sivalLo !== undefined || record.sivalHi !== undefined) {
    const lo = (record.sivalLo ?? 0) >>> 0
    const hi = (record.sivalHi ?? 0) >>> 0
    view.setInt32(byteOffset + SignalfdSiginfoLayout.INT, lo | 0, true)
    view.setBigUint64(
      byteOffset + SignalfdSiginfoLayout.PTR,
      (BigInt(hi) << 32n) | BigInt(lo),
      true,
    )
  }
}

function recordForStandardSignal(signal: number, sigchldInfoWord: bigint): SignalfdRecord {
  if (signal !== Signal.SIGCHLD) return { signo: signal, code: SiCode.SI_USER }
  const info = unpackSigchldInfo(sigchldInfoWord)
  return {
    signo: Signal.SIGCHLD,
    code: info.code,
    pid: info.pid,
    status: info.status,
  }
}

function recordForQueuedSignal(signal: number, queued: ClaimedSignalInfo): SignalfdRecord {
  if (isChildClaim(queued)) return { signo: signal, ...queued }
  if (queued.code !== SiCode.SI_TIMER) {
    return {
      signo: signal,
      code: queued.code,
      pid: queued.pid,
      uid: queued.uid,
      sivalLo: queued.value,
    }
  }
  return {
    signo: signal,
    code: queued.code,
    tid: queued.timerId,
    overrun: queued.overrun,
    sivalLo: queued.sivalLo,
    sivalHi: queued.sivalHi,
  }
}

function encodeSignalfdBatch(records: readonly SignalfdRecord[]): Uint8Array {
  if (records.length === 0) return EMPTY_SIGNALFD_REPLY
  const out = new Uint8Array(records.length * SignalfdSiginfoLayout.BYTES)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  for (let i = 0; i < records.length; i++) {
    encodeSignalfdSiginfo(view, i * SignalfdSiginfoLayout.BYTES, records[i]!)
  }
  return out
}

/**
 * Single-realm / Phase 1 fork child fallback: dequeue up to `maxRecords` ordinary pending signals
 * matching `mask` directly from `signals`.
 */
export function claimSignalfdLocal(
  signals: SignalTransport,
  mask: bigint,
  maxRecords: number,
): Uint8Array {
  const limit = Math.min(Math.max(0, maxRecords | 0), SIGNALFD_MAX_CLAIM_BATCH)
  if (limit === 0 || mask === 0n) return EMPTY_SIGNALFD_REPLY
  const records: SignalfdRecord[] = []
  while (records.length < limit) {
    const claimed = takeMaskedPendingSignalWithInfo(
      signals.signalState,
      mask,
      signals.interrupt,
      signals.sigchldInfo,
    )
    if (claimed.signal === 0 || claimed.source !== PendingSource.STANDARD) break
    records.push(recordForStandardSignal(claimed.signal, claimed.sigchldInfoWord))
  }
  return encodeSignalfdBatch(records)
}

/**
 * Owner-serialized `CLAIM_SIGNALFD(ofdId, maxRecords)`: atomically dequeues ordinary and POSIX
 * timer signals matching `store.get(ofdId)` in a single `ProcessOwner` turn, formatting exact
 * 128-byte Linux `struct signalfd_siginfo` records. Secondary pthreads always claim 0 records.
 */
export function serveClaimSignalfd(
  image: OwnerImage,
  store: SignalfdMaskStore,
  ofdId: bigint,
  maxRecords: number,
): { readonly result: number; readonly replyPayload: Uint8Array } {
  const selfRow = directoryState(image.handle)
  if (
    controlLoad(selfRow.imageAdmission) !== image.generation ||
    readOutcome(selfRow.signals.outcome)
  ) {
    throw new ProcessError(ProcessErrno.SRCH, "image is no longer current")
  }
  if (selfRow.processKind === "thread" || imageSignalClaim(image, selfRow) !== SignalClaim.MAIN) {
    return { result: 0, replyPayload: EMPTY_SIGNALFD_REPLY }
  }
  const limit = Math.min(Math.max(0, maxRecords | 0), SIGNALFD_MAX_CLAIM_BATCH)
  const mask = store.get(ofdId)
  if (limit === 0 || mask === undefined || mask === 0n) {
    return { result: 0, replyPayload: EMPTY_SIGNALFD_REPLY }
  }
  const pending = image.root.pendingSignals
  const records: SignalfdRecord[] = []
  let activeMask = mask
  while (records.length < limit && activeMask !== 0n) {
    const claimed = takeMaskedPendingSignalWithInfo(
      selfRow.signals.signalState,
      activeMask,
      selfRow.signals.interrupt,
      selfRow.signals.sigchldInfo,
      pending !== undefined,
    )
    if (claimed.signal === 0) break
    if (claimed.source === PendingSource.STANDARD) {
      records.push(recordForStandardSignal(claimed.signal, claimed.sigchldInfoWord))
      continue
    }
    const queued = pending?.claim(selfRow, claimed.signal, true) ?? null
    if (!queued) {
      if (!pending) activeMask &= ~(1n << BigInt(claimed.signal - 1))
      continue
    }
    records.push(recordForQueuedSignal(claimed.signal, queued))
  }
  return { result: records.length, replyPayload: encodeSignalfdBatch(records) }
}

export interface EpollSignalEvent {
  readonly root: number
  readonly pid: number
  readonly signal: number
}

interface PendingAck {
  readonly root: number
  resolve(result: number): void
}

/**
 * Fatal guest signals whose sender waits until the page has revoked the killed processes' host
 * access. Each resolves to 0 or a negated errno, once.
 */
export class SignalAcks {
  readonly #pending = new Map<number, PendingAck>()
  #next = 1

  /** Post a notice that carries a fresh id, then wait for its answer. A failed post waits for none. */
  request(root: number, post: (id: number) => void): Promise<number> {
    const id = this.#next++
    const { promise, resolve } = Promise.withResolvers<number>()
    this.#pending.set(id, { root, resolve })
    try {
      post(id)
    } catch (error) {
      this.#pending.delete(id)
      throw error
    }
    return promise
  }

  acknowledge(id: number, ok: boolean, errno: number = EIO): void {
    const pending = this.#pending.get(id)
    if (!pending) return
    this.#pending.delete(id)
    pending.resolve(ok ? 0 : -errno)
  }

  /** The page released `root`: no answer will name its processes. */
  releaseRoot(root: number): void {
    for (const [id, pending] of Array.from(this.#pending)) {
      if (pending.root !== root) continue
      this.#pending.delete(id)
      pending.resolve(-ProcessErrno.SRCH)
    }
  }

  releaseAll(): void {
    for (const pending of Array.from(this.#pending.values())) pending.resolve(-EIO)
    this.#pending.clear()
  }
}

/**
 * Process-owner Worker state for forwarding `(pid, signal)` and TTY transition wake hints to
 * `waffle-fs` only while watched, and linearizing guest `kill` replies against `waffle-fs`.
 */
export class OwnerEpollWatches {
  private readonly watchedSignalPids = new Set<number>()
  private watchingTtys = false
  private nextAck = 1
  private readonly pendingAcks = new Map<
    number,
    { readonly root: number; readonly resolve: () => void }
  >()
  private activeBatch: EpollSignalEvent[] | undefined

  constructor(
    private readonly emitSignal: (
      root: number,
      pid: number,
      signal: number,
      ack?: number,
    ) => boolean,
    private readonly emitTty: (root: number, slot: number) => void,
    private readonly isFaulted: () => boolean,
  ) {}

  watchSignal(pid: number, watching: boolean): void {
    if (watching) this.watchedSignalPids.add(pid)
    else this.watchedSignalPids.delete(pid)
  }

  watchTty(watching: boolean): void {
    this.watchingTtys = watching
  }

  acknowledge(id: number): void {
    const pending = this.pendingAcks.get(id)
    if (!pending) return
    this.pendingAcks.delete(id)
    pending.resolve()
  }

  releaseRoot(root: number): void {
    for (const [id, pending] of Array.from(this.pendingAcks)) {
      if (pending.root !== root) continue
      this.pendingAcks.delete(id)
      pending.resolve()
    }
  }

  releaseAll(): void {
    for (const pending of Array.from(this.pendingAcks.values())) pending.resolve()
    this.pendingAcks.clear()
  }

  notifySignal(root: number, pid: number, signal: number): void {
    if (this.isFaulted() || !this.watchedSignalPids.has(pid)) return
    if (this.activeBatch) {
      this.activeBatch.push({ root, pid, signal })
      return
    }
    this.emitSignal(root, pid, signal)
  }

  notifyTty(root: number, slot: number): void {
    if (this.isFaulted() || !this.watchingTtys) return
    this.emitTty(root, slot)
  }

  collect<T>(run: () => T): { readonly value: T; readonly batch: readonly EpollSignalEvent[] } {
    const batch: EpollSignalEvent[] = []
    this.activeBatch = batch
    try {
      return { value: run(), batch }
    } finally {
      this.activeBatch = undefined
    }
  }

  async flush(batch: readonly EpollSignalEvent[]): Promise<void> {
    if (batch.length === 0 || this.isFaulted()) return
    const waits: Promise<void>[] = []
    for (const entry of batch) {
      const ack = this.nextAck++
      const done = Promise.withResolvers<void>()
      this.pendingAcks.set(ack, { root: entry.root, resolve: done.resolve })
      const posted = this.emitSignal(entry.root, entry.pid, entry.signal, ack)
      if (!posted) {
        this.pendingAcks.delete(ack)
        done.resolve()
      } else {
        waits.push(done.promise)
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }
}

/** Build a `SIGNAL_RESULT` page reply for a page-initiated signal request. */
export function buildPageSignalReply(
  id: number,
  root: OwnerRoot | undefined,
  run: (root: OwnerRoot) => {
    readonly found: boolean
    readonly delivered: boolean
    readonly pids: readonly number[]
    readonly fatalPids: readonly number[]
  },
  onFatal: (root: OwnerRoot) => void,
): Extract<ServicePageMessage, { type: typeof OwnerPageType.SIGNAL_RESULT }> {
  if (!root) {
    return {
      type: OwnerPageType.SIGNAL_RESULT,
      id,
      ok: false,
      found: false,
      delivered: false,
      pids: [],
      fatalPids: [],
      errno: ProcessErrno.SRCH,
    }
  }
  try {
    const outcome = run(root)
    if (outcome.fatalPids.length > 0) onFatal(root)
    return {
      type: OwnerPageType.SIGNAL_RESULT,
      id,
      ok: true,
      found: outcome.found,
      delivered: outcome.delivered,
      pids: outcome.pids,
      fatalPids: outcome.fatalPids,
    }
  } catch (error) {
    return {
      type: OwnerPageType.SIGNAL_RESULT,
      id,
      ok: false,
      found: false,
      delivered: false,
      pids: [],
      fatalPids: [],
      errno: spawnError(error).errno,
    }
  }
}
