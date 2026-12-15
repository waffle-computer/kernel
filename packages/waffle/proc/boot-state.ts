import { BootOutcomeKind } from "../core/control/boot-types.js"
import { EBUSY, ENOSYS } from "../core/control/errno.js"
import { controlLoad, controlNotify, controlStore } from "./control.js"
import {
  directoryProcesses,
  directoryReaperPid,
  findDirectoryProcess,
  isCollectedProcess,
  wakeDirectory,
  type DirectoryHandle,
} from "./directory.js"
import { objectFreeze } from "./intrinsics.ts"
import { readOutcome } from "./outcome.js"
import { terminateSignal, wakeParkWord, type SignalTransport } from "./signals.js"
import {
  PowerAction,
  powerActionForRebootCommand,
  ProcessErrno,
  ProcessError,
  Signal,
  type ProcessExit,
} from "./types.js"
import type { OwnerRoot } from "./owner/spawn.js"
import type { GuestSignalOutcome } from "./owner/signals.js"

type DirectoryProcess = ReturnType<typeof directoryProcesses> extends Generator<infer T> ? T : never

/** Serialized boot lifecycle state owned exclusively by `ProcessOwner`. */
export const BootState = objectFreeze({
  NONE: "none",
  RUNNING: "running",
  POWER_REBOOT: "power-reboot",
  POWER_POWEROFF: "power-poweroff",
  POWER_HALT: "power-halt",
  FORCE_STOPPED: "force-stopped",
  INIT_EXITED: "init-exited",
} as const)
export type BootState = (typeof BootState)[keyof typeof BootState]

export { BootOutcomeKind }

/** Terminal outcome of a booted Waffle system. */
export type BootOutcome =
  | { readonly kind: typeof BootOutcomeKind.POWER_ACTION; readonly action: PowerAction }
  | { readonly kind: typeof BootOutcomeKind.INIT_EXITED; readonly exit: ProcessExit }
  | { readonly kind: typeof BootOutcomeKind.STOPPED }

export interface BootTransitionResult {
  readonly transitioned: boolean
  readonly outcome: BootOutcome
  readonly forcedSignals?: GuestSignalOutcome
}

export function isBootedRoot(root: Pick<OwnerRoot, "directory">): boolean {
  return directoryReaperPid(root.directory) !== 0
}

export function bootReaperPid(root: Pick<OwnerRoot, "directory">): number {
  return directoryReaperPid(root.directory)
}

export function isProtectedInit(root: Pick<OwnerRoot, "directory">, logicalPid: number): boolean {
  const reaper = directoryReaperPid(root.directory)
  return reaper !== 0 && logicalPid === reaper
}

export function isBootAdmissionOpen(root: { readonly bootState?: BootState }): boolean {
  return (
    root.bootState === undefined ||
    root.bootState === BootState.NONE ||
    root.bootState === BootState.RUNNING
  )
}

/** Reject new process/thread/exec admission once a booted root has left `RUNNING`. */
export function assertBootAdmissionOpen(root: { readonly bootState?: BootState }): void {
  if (!isBootAdmissionOpen(root)) {
    throw new ProcessError(ProcessErrno.AGAIN, "booted system is shutting down")
  }
}

function powerBootState(action: PowerAction): BootState {
  if (action === PowerAction.Reboot) return BootState.POWER_REBOOT
  if (action === PowerAction.PowerOff) return BootState.POWER_POWEROFF
  return BootState.POWER_HALT
}

function findInitRow(root: OwnerRoot): DirectoryProcess | undefined {
  const reaper = bootReaperPid(root)
  if (reaper === 0) return undefined
  const probe: DirectoryHandle = { directory: root.directory, slot: -1, pid: 0 }
  try {
    return findDirectoryProcess(probe, reaper)
  } catch (error) {
    if (isCollectedProcess(error)) return undefined
    throw error
  }
}

function readBootInitOutcome(root: OwnerRoot): ProcessExit | null {
  const initRow = findInitRow(root)
  if (!initRow) return null
  try {
    return readOutcome(initRow.signals.outcome)
  } catch (error) {
    if (isCollectedProcess(error)) return null
    throw error
  }
}

function wakeRowParks(root: OwnerRoot, pid: number): void {
  const parks = root.imageParks?.get(pid)
  if (!parks) return
  for (const park of parks) wakeParkWord(park)
}

function primaryRowPark(root: OwnerRoot, pid: number): Int32Array | undefined {
  const main = root.threads?.mainImage(pid)?.park
  if (main) return main
  const parks = root.imageParks?.get(pid)
  if (!parks || parks.size === 0) return undefined
  return parks.values().next().value
}

function clearRowStopAndKill(
  root: OwnerRoot,
  row: DirectoryProcess,
  pids: number[],
  fatalPids: number[],
): void {
  try {
    if (row.signals.jobStop && controlLoad(row.signals.jobStop, 0) !== 0) {
      controlStore(row.signals.jobStop, 0, 0)
      controlNotify(row.signals.jobStop, 0)
    }
    const primary = primaryRowPark(root, row.pid)
    const transport: SignalTransport = primary ? { ...row.signals, park: primary } : row.signals
    const killed = terminateSignal(transport, Signal.SIGKILL)
    const settled = readOutcome(row.signals.outcome)
    if (killed || settled !== null) {
      pids.push(row.pid)
      fatalPids.push(row.pid)
      root.pipes.revoke(row.pid)
      root.threads?.settlePermits(row.pid)
      wakeRowParks(root, row.pid)
    }
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/**
 * Force-retire every live row in a booted root with host-forced `SIGKILL` (bypassing PID 1
 * immunity), cancel timers, clear job stops, revoke pipes, and hang up all PTYs.
 */
function forceRetireBootTree(root: OwnerRoot): GuestSignalOutcome {
  root.timers?.dispose()
  root.jobControl.logicalStops.clear()
  root.jobControl.pendingStops.clear()
  const pids: number[] = []
  const fatalPids: number[] = []
  for (const row of directoryProcesses(root.directory)) {
    clearRowStopAndKill(root, row, pids, fatalPids)
  }
  root.ttys.hangupAll()
  wakeDirectory(root.directory)
  return { pids, fatalPids, signal: Signal.SIGKILL }
}

/**
 * Latch `INIT_EXITED` if PID 1 has claimed an exit/crash outcome while `bootState === RUNNING`.
 * Returns `undefined` when PID 1 is still live or a terminal boot state was already latched.
 */
export function transitionBootOnInitExit(
  root: OwnerRoot,
  knownExit?: ProcessExit,
): BootTransitionResult | undefined {
  if (root.bootState !== BootState.RUNNING) return undefined
  const exit = knownExit ?? readBootInitOutcome(root)
  if (!exit) return undefined
  const outcome: BootOutcome = { kind: BootOutcomeKind.INIT_EXITED, exit }
  root.bootState = BootState.INIT_EXITED
  root.bootOutcome = outcome
  const forcedSignals = forceRetireBootTree(root)
  return { transitioned: true, outcome, forcedSignals }
}

export type RebootTransitionResult =
  | { readonly ok: true; readonly transition: BootTransitionResult }
  | { readonly ok: false; readonly errno: number; readonly initTransition?: BootTransitionResult }

/**
 * Validate and commit guest `runtime_proc.reboot(cmd)` serialized on `ProcessOwner`.
 * Returns `-ENOSYS` in library mode, `-EINVAL` on unknown commands, and `-EBUSY` if PID 1
 * already exited or a shutdown transition was already latched.
 */
export function transitionBootOnReboot(
  root: OwnerRoot,
  callerLogicalPid: number,
  cmd: number,
): RebootTransitionResult {
  if (!isBootedRoot(root)) return { ok: false, errno: ENOSYS }
  const action = powerActionForRebootCommand(cmd)
  if (!action) return { ok: false, errno: ProcessErrno.INVAL }
  if (root.bootState !== BootState.RUNNING) return { ok: false, errno: EBUSY }
  const reaper = bootReaperPid(root)
  if (callerLogicalPid !== reaper) {
    const initExit = readBootInitOutcome(root)
    if (initExit) {
      const initTransition = transitionBootOnInitExit(root, initExit)
      return { ok: false, errno: EBUSY, initTransition }
    }
  }
  const outcome: BootOutcome = { kind: BootOutcomeKind.POWER_ACTION, action }
  root.bootState = powerBootState(action)
  root.bootOutcome = outcome
  const forcedSignals = forceRetireBootTree(root)
  return { ok: true, transition: { transitioned: true, outcome, forcedSignals } }
}

/**
 * Host-initiated `boot.forceStop()` serialized on `ProcessOwner`.
 * Preserves any already-latched outcome (or an already-claimed PID 1 exit outcome), otherwise
 * latches `FORCE_STOPPED` and force-retires every live process in the booted tree.
 */
export function transitionBootOnForceStop(root: OwnerRoot): BootTransitionResult {
  if (root.bootState !== BootState.RUNNING) {
    const outcome: BootOutcome = root.bootOutcome ?? { kind: BootOutcomeKind.STOPPED }
    const forcedSignals = forceRetireBootTree(root)
    return { transitioned: false, outcome, forcedSignals }
  }
  const initExit = readBootInitOutcome(root)
  if (initExit) {
    return transitionBootOnInitExit(root, initExit)!
  }
  const outcome: BootOutcome = { kind: BootOutcomeKind.STOPPED }
  root.bootState = BootState.FORCE_STOPPED
  root.bootOutcome = outcome
  const forcedSignals = forceRetireBootTree(root)
  return { transitioned: true, outcome, forcedSignals }
}
