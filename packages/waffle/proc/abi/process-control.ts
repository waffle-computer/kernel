import { ENOSYS as NOSYS } from "../../core/control/errno.ts"
import { RuntimeSignalMode } from "../../core/control/signal-restart.ts"
import { checkedKillSignal, ProcessErrno } from "../types.ts"
import type { ProcessChildMode, ProcessService } from "../abi.ts"

export interface ProcessControlHost {
  readonly pid: number
  readonly service: ProcessService
  readonly childMode: ProcessChildMode | undefined
  readonly signalBackend: { signal(sig: number, mode: number): number }
  readonly landingPending: boolean
  pending(): boolean
  afterJobControlAction(): void
  dispatchPendingSignals(): void
}

export function runRebootImport(host: ProcessControlHost, cmd: number): number {
  if (host.childMode) return -ProcessErrno.PERM
  if (!host.service.reboot) return -NOSYS
  return host.service.reboot(cmd)
}

export function runKillImport(host: ProcessControlHost, pid: number, signal: number): number {
  if (host.childMode) return runChildModeKill(host, host.childMode.childPid, pid, signal)
  const sig = checkedKillSignal(signal)
  if (pid === -1) {
    if (!host.service.isBooted?.()) return -NOSYS
    host.service.kill(pid, sig)
    afterSignalSent(host)
    return 0
  }
  const settled = checkPidSignal(host, pid, sig)
  if (settled !== undefined) return settled
  host.service.kill(pid, sig)
  afterSignalSent(host)
  return 0
}

/**
 * `sigqueue(pid, sig, value)` with `kill`'s authority. It names one process: `pid <= 0` fails
 * `ESRCH` before the signal is checked, as Linux `rt_sigqueueinfo` does.
 */
export function runSigqueueImport(
  host: ProcessControlHost,
  pid: number,
  signal: number,
  value: number,
): number {
  if (pid <= 0) return -ProcessErrno.SRCH
  if (host.childMode) return runChildModeKill(host, host.childMode.childPid, pid, signal)
  const sig = checkedKillSignal(signal)
  if (!host.service.sigqueue) return -NOSYS
  const settled = checkPidSignal(host, pid, sig)
  if (settled !== undefined) return settled
  host.service.sigqueue(pid, sig, value)
  afterSignalSent(host)
  return 0
}

/** A fork child before exec may signal only itself, which it raises locally. */
function runChildModeKill(
  host: ProcessControlHost,
  childPid: number,
  pid: number,
  signal: number,
): number {
  if (pid !== childPid) return -ProcessErrno.PERM
  const sig = checkedKillSignal(signal)
  if (sig === 0) return 0
  return host.signalBackend.signal(sig, RuntimeSignalMode.RAISE)
}

/**
 * The permission check every signal sent to one process takes. Returns `-EPERM` for a target
 * outside the caller's control, 0 for an answered signal 0 probe, or undefined to send.
 */
function checkPidSignal(host: ProcessControlHost, pid: number, sig: number): number | undefined {
  const allowed =
    sig === 0 && host.service.canProbe
      ? host.service.canProbe(host.pid, pid)
      : host.service.canSignal?.(host.pid, pid)
  if (allowed === false) return -ProcessErrno.PERM
  if (sig === 0 && allowed === true) return 0
  return undefined
}

function afterSignalSent(host: ProcessControlHost): void {
  host.afterJobControlAction()
  if (!host.landingPending && host.pending()) host.dispatchPendingSignals()
}

export function runKillJobImport(host: ProcessControlHost, job: number, signal: number): number {
  if (host.childMode) return -ProcessErrno.PERM
  const sig = checkedKillSignal(signal)
  const allowed =
    sig === 0 && host.service.canProbeJob
      ? host.service.canProbeJob(host.pid, job)
      : host.service.canSignalJob?.(host.pid, job)
  if (allowed === false) return -ProcessErrno.PERM
  if (sig === 0 && allowed === true) return 0
  host.service.killJob(job, sig)
  afterSignalSent(host)
  return 0
}

export function runGetpgidImport(host: ProcessControlHost, pid: number): number {
  if (host.childMode) {
    if (pid !== 0 && pid !== host.childMode.childPid) return -ProcessErrno.PERM
    return host.service.getpgid?.(host.pid, 0) ?? -NOSYS
  }
  return host.service.getpgid?.(host.pid, pid) ?? -NOSYS
}

export function runGetsidImport(host: ProcessControlHost, pid: number): number {
  if (host.childMode) {
    if (pid !== 0 && pid !== host.childMode.childPid) return -ProcessErrno.PERM
    return host.service.getsid?.(host.pid, 0) ?? -NOSYS
  }
  return host.service.getsid?.(host.pid, pid) ?? -NOSYS
}
