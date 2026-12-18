import { ErrnoName } from "../../core/control/errno-name.ts"
import { EINTR } from "../../core/control/errno.js"
import { microsToNs } from "../../core/control/clock-ticks.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
} from "../../core/control/signal-restart.js"
import { type ControlCells, controlLoad, controlWait } from "../control.js"
import { directoryRow, SigchldCode } from "../directory/admission.js"
import { cpuAccount, waitedCpuTime } from "../directory/cpu-time.js"
import {
  collectWaitedChild,
  directoryProcesses,
  directoryState,
  isCollectedProcess,
  peekConfirmedDirectoryProcess,
  type DirectoryHandle,
  type WaitedProcess,
} from "../directory.js"
import { dataViewSetBigInt64, dataViewSetInt32, objectFreeze } from "../intrinsics.ts"
import { claimWaitEvent, type OutcomeWord, peekWaitEvent } from "../outcome.js"
import type { ProcessRecord } from "../table.js"
import {
  ProcessExitKind,
  ProcessWaitStateKind,
  checkedWaitIdOptions,
  checkedWaitIdSelector,
  ProcessErrno,
  ProcessError,
  Signal,
  WAITID_RESULT_BYTES,
  WAITID_USAGE_RESULT_BYTES,
  WaitFlag,
  WaitIdOptions,
  WaitIdType,
  type ProcessExit,
  type ProcessWaitStateEvent,
  type WaitIdResult,
  ObservationSourceKind,
} from "../types.js"
import type { SignalDispatcher } from "./signal-dispatcher.js"

const EMPTY_WAITID_RESULT: WaitIdResult = objectFreeze({
  pid: 0,
  code: 0,
  status: 0,
  uid: 0,
  signo: 0,
})

function waitIdResultFromExit(logicalPid: number, exit: ProcessExit): WaitIdResult {
  if (exit.kind === ProcessExitKind.EXITED) {
    return objectFreeze({
      pid: logicalPid,
      code: SigchldCode.CLD_EXITED,
      status: exit.code & 0xff,
      uid: 0,
      signo: Signal.SIGCHLD,
    })
  }
  if (exit.kind === ProcessExitKind.SIGNALED) {
    return objectFreeze({
      pid: logicalPid,
      code: SigchldCode.CLD_KILLED,
      status: exit.code & 0x7f,
      uid: 0,
      signo: Signal.SIGCHLD,
    })
  }
  return objectFreeze({
    pid: logicalPid,
    code: SigchldCode.CLD_EXITED,
    status:
      exit.kind === ProcessExitKind.START_FAILED && exit.error === ErrnoName.ENOENT ? 127 : 126,
    uid: 0,
    signo: Signal.SIGCHLD,
  })
}

function waitIdResultFromStateEvent(
  logicalPid: number,
  event: ProcessWaitStateEvent,
): WaitIdResult {
  if (event.kind === ProcessWaitStateKind.STOPPED) {
    return objectFreeze({
      pid: logicalPid,
      code: SigchldCode.CLD_STOPPED,
      status: event.code,
      uid: 0,
      signo: Signal.SIGCHLD,
    })
  }
  return objectFreeze({
    pid: logicalPid,
    code: SigchldCode.CLD_CONTINUED,
    status: Signal.SIGCONT,
    uid: 0,
    signo: Signal.SIGCHLD,
  })
}

/** The CPU time of a child and of the children it waited for. */
function childCpuMicros(child: DirectoryHandle): number {
  return waitedCpuTime(cpuAccount(directoryRow(child.directory, child.slot), child.pid))
}

/** A supervisor child with no directory row has no CPU clock. */
function recordCpuMicros(record: ProcessRecord): number {
  const { observation } = record
  return observation.kind === ObservationSourceKind.STANDALONE ? 0 : childCpuMicros(observation)
}

/** The event's result, with the child's CPU time when the caller asked for `WUSAGE`. */
function withUsage(result: WaitIdResult, cpuMicros: number | undefined): WaitIdResult {
  return cpuMicros === undefined ? result : objectFreeze({ ...result, cpuMicros })
}

type DirectoryChild = ReturnType<typeof directoryProcesses> extends Generator<infer T> ? T : never

function matchesWaitSelector(
  child: DirectoryChild,
  idtype: number,
  id: number,
  targetPgid: number,
): boolean {
  if (idtype === WaitIdType.P_ALL) return true
  if (idtype === WaitIdType.P_PID) return child.pid === id
  return controlLoad(child.membership, 0) === targetPgid
}

/**
 * Take a child's event. With `WUSAGE` its CPU time is read only once the event is seen: an exit is
 * confirmed after the child's last charge, and a stopped child charged its stretch before it
 * acknowledged the stop. A collecting wait takes the time the collection credited.
 */
function tryConsumeDirectoryChild(
  directory: SharedArrayBuffer,
  child: DirectoryChild,
  options: number,
  onReaped: () => void,
): WaitIdResult | null {
  const nowait = (options & WaitIdOptions.WNOWAIT) !== 0
  const handle = { directory, slot: child.slot, pid: child.pid }
  const usage = () => ((options & WaitIdOptions.WUSAGE) === 0 ? undefined : childCpuMicros(handle))
  if (
    (options & WaitIdOptions.WEXITED) !== 0 &&
    controlLoad(child.confirmed) !== 0 &&
    controlLoad(child.jobConfirmed) !== 0
  ) {
    const exited = nowait ? peekedExit(handle, usage) : collectedExit(handle, options, onReaped)
    if (exited)
      return withUsage(
        waitIdResultFromExit(child.processIdentity.pid, exited.exit),
        exited.cpuMicros,
      )
  }
  const event = takeStateEvent(child.signals.outcome, options)
  return event && withUsage(waitIdResultFromStateEvent(child.processIdentity.pid, event), usage())
}

function peekedExit(handle: DirectoryHandle, usage: () => number | undefined) {
  const exit = peekConfirmedDirectoryProcess(handle)
  return exit && { exit, cpuMicros: usage() }
}

function collectedExit(handle: DirectoryHandle, options: number, onReaped: () => void) {
  const waited = collectWaitedChild(handle)
  onReaped()
  const usage = (options & WaitIdOptions.WUSAGE) !== 0
  return { exit: waited.exit, cpuMicros: usage ? waited.cpuMicros : undefined }
}

/** A stop or continue event the options ask for, claimed, or only seen with `WNOWAIT`. */
function takeStateEvent(outcome: OutcomeWord, options: number) {
  const nowait = (options & WaitIdOptions.WNOWAIT) !== 0
  const take = (flag: number) =>
    nowait ? peekWaitEvent(outcome, flag) : claimWaitEvent(outcome, flag)
  const stop = (options & WaitIdOptions.WSTOPPED) !== 0 ? take(WaitFlag.UNTRACED) : null
  if (stop) return stop
  return (options & WaitIdOptions.WCONTINUED) !== 0 ? take(WaitFlag.CONTINUED) : null
}

function resolveTargetPgid(idtype: number, id: number, callerPgid: () => number): number {
  if (idtype !== WaitIdType.P_PGID) return 0
  return id === 0 ? callerPgid() : id
}

/**
 * Evaluate one non-blocking `waitid` pass over a shared process directory.
 * Throws `-ECHILD` if no matching child process exists, returns `EMPTY_WAITID_RESULT` if `WNOHANG`
 * is set with matching running children, or returns `null` when a blocking caller should park.
 */
export function waitIdDirectory(
  directory: SharedArrayBuffer,
  parentPid: number,
  idtype: number,
  id: number,
  options: number,
  resolveCallerPgid: () => number,
  onReaped: () => void,
): WaitIdResult | null {
  checkedWaitIdSelector(idtype, id)
  const checkedOptions = checkedWaitIdOptions(options)
  const targetPgid = resolveTargetPgid(idtype, id, resolveCallerPgid)
  let matchedAny = false
  for (const child of directoryProcesses(directory)) {
    if (child.parentPid !== parentPid || child.processKind === "thread") continue
    try {
      if (controlLoad(child.jobPending, 0) < 0) continue
      if (!matchesWaitSelector(child, idtype, id, targetPgid)) continue
      const result = tryConsumeDirectoryChild(directory, child, checkedOptions, onReaped)
      if (result) return result
      matchedAny = true
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }
  if (!matchedAny) {
    throw new ProcessError(ProcessErrno.CHILD, "no matching child process")
  }
  return (checkedOptions & WaitIdOptions.WNOHANG) !== 0 ? EMPTY_WAITID_RESULT : null
}

export interface SupervisorWaitIdHost {
  readonly records: readonly ProcessRecord[]
  readonly parentRecord: ProcessRecord
  checkChildAccess(pid: number): boolean
  /** Collect the child, with the CPU time its parent was credited. */
  reap(pid: number): WaitedProcess
}

function recordPgid(record: ProcessRecord): number | undefined {
  if (record.observation.kind === ObservationSourceKind.STANDALONE)
    return record.rootPid ?? record.pid
  try {
    return controlLoad(directoryState(record.observation).membership, 0)
  } catch (error) {
    if (isCollectedProcess(error)) return undefined
    throw error
  }
}

function tryConsumeSupervisorChild(
  host: SupervisorWaitIdHost,
  record: ProcessRecord,
  options: number,
): WaitIdResult | null {
  const nowait = (options & WaitIdOptions.WNOWAIT) !== 0
  const wantsUsage = (options & WaitIdOptions.WUSAGE) !== 0
  const usage = () => (wantsUsage ? recordCpuMicros(record) : undefined)
  if ((options & WaitIdOptions.WEXITED) !== 0 && record.result) {
    const { pid } = record.processIdentity
    if (nowait) return withUsage(waitIdResultFromExit(pid, record.result), usage())
    const { exit, cpuMicros } = host.reap(record.pid)
    return withUsage(waitIdResultFromExit(pid, exit), wantsUsage ? cpuMicros : undefined)
  }
  const event = takeStateEvent(record.outcome, options)
  return event && withUsage(waitIdResultFromStateEvent(record.processIdentity.pid, event), usage())
}

/** Evaluate one non-blocking `waitid` pass over an in-process `ProcessSupervisor` table. */
export function waitIdSupervisor(
  host: SupervisorWaitIdHost,
  parentPid: number,
  idtype: number,
  id: number,
  options: number,
): WaitIdResult | null {
  checkedWaitIdSelector(idtype, id)
  const checked = checkedWaitIdOptions(options)
  const targetPgid = resolveTargetPgid(idtype, id, () => {
    const pgid = recordPgid(host.parentRecord)
    if (pgid === undefined) {
      throw new ProcessError(ProcessErrno.SRCH, "caller process was collected")
    }
    return pgid
  })
  let matchedAny = false
  for (let i = 0; i < host.records.length; i++) {
    const record = host.records[i]!
    if (record.parentPid !== parentPid || record.processKind === "thread") continue
    if (idtype === WaitIdType.P_PID && record.pid !== id) continue
    if (idtype === WaitIdType.P_PGID && recordPgid(record) !== targetPgid) continue
    if (!host.checkChildAccess(record.pid)) continue
    const result = tryConsumeSupervisorChild(host, record, checked)
    if (result) return result
    matchedAny = true
  }
  if (!matchedAny) {
    throw new ProcessError(ProcessErrno.CHILD, "no matching child process")
  }
  return (checked & WaitIdOptions.WNOHANG) !== 0 ? EMPTY_WAITID_RESULT : null
}

export interface WaitIdImportHost {
  readonly dispatcher?: SignalDispatcher
  readonly wake?: Int32Array
  readonly word: ControlCells
  readonly waitTimeout: number
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  registerWaitWake?(): (() => void) | undefined
  span(ptr: number, length: number): Uint8Array
  view(ptr: number, length: number): DataView
  checkFatal(): void
  afterJobControlAction(): void
  pending(): boolean
  query(idtype: number, id: number, options: number): WaitIdResult | null
}

/** A caller that does not ask for usage passes a buffer of only the shorter size. */
function resultBytes(options: number): number {
  return (options & WaitIdOptions.WUSAGE) === 0 ? WAITID_RESULT_BYTES : WAITID_USAGE_RESULT_BYTES
}

/** `WUSAGE` adds 4 bytes of padding, then the 64-bit CPU time. */
const USAGE_PADDING_OFFSET = 20
const USAGE_OFFSET = 24

function writeWaitIdResult(
  host: WaitIdImportHost,
  ptr: number,
  options: number,
  result: WaitIdResult,
): void {
  const bytes = resultBytes(options)
  const view = host.view(ptr, bytes)
  if (bytes === WAITID_USAGE_RESULT_BYTES) {
    dataViewSetInt32(view, USAGE_PADDING_OFFSET, 0, true)
    dataViewSetBigInt64(view, USAGE_OFFSET, microsToNs(result.cpuMicros ?? 0), true)
  }
  dataViewSetInt32(view, 0, result.pid | 0, true)
  dataViewSetInt32(view, 4, result.code | 0, true)
  dataViewSetInt32(view, 8, result.status | 0, true)
  dataViewSetInt32(view, 12, result.uid | 0, true)
  dataViewSetInt32(view, 16, result.signo | 0, true)
}

/** Shared `runtime_proc.waitid` host ABI execution with `RestartClass.SYS` and `memory.grow()` revalidation. */
export function runWaitIdImport(
  host: WaitIdImportHost,
  idtype: number,
  id: number,
  options: number,
  outPtr: number,
): number {
  checkedWaitIdSelector(idtype, id)
  const checked = checkedWaitIdOptions(options)
  // Validate output span strictly before any scan or consumption.
  const bytes = resultBytes(checked)
  host.span(outPtr, bytes)
  if ((checked & WaitIdOptions.WNOHANG) !== 0) {
    return runInterruptibleImport(
      host.dispatcher,
      () => {
        host.checkFatal()
        host.span(outPtr, bytes)
        const result = host.query(idtype, id, checked)
        writeWaitIdResult(host, outPtr, checked, result ?? EMPTY_WAITID_RESULT)
        return 0
      },
      () => -EINTR,
    )
  }
  const release = host.registerWaitWake?.()
  const pollWaitId = (): number => {
    for (;;) {
      host.checkFatal()
      const sequence = controlLoad(host.word, 0)
      host.afterJobControlAction()
      // Re-validate output span in case a restarted signal handler grew guest memory.
      host.span(outPtr, bytes)
      const result = host.query(idtype, id, checked)
      if (result !== null) {
        writeWaitIdResult(host, outPtr, checked, result)
        return 0
      }
      host.checkFatal()
      if (host.pending()) throw new RestartError(RestartClass.SYS)
      if (host.wait) host.wait(host.waitTimeout, host.word, sequence)
      else controlWait(host.word, 0, sequence, host.waitTimeout)
    }
  }
  try {
    return runInterruptibleImport(host.dispatcher, pollWaitId, () => -EINTR)
  } finally {
    release?.()
  }
}
