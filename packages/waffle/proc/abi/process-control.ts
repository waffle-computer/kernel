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
  if (host.childMode) {
    if (pid !== host.childMode.childPid) return -ProcessErrno.PERM
    const sig = checkedKillSignal(signal)
    if (sig === 0) return 0
    return host.signalBackend.signal(sig, RuntimeSignalMode.RAISE)
  }
  const sig = checkedKillSignal(signal)
  if (pid === -1) {
    if (!host.service.isBooted?.()) return -NOSYS
    host.service.kill(pid, sig)
    host.afterJobControlAction()
    if (!host.landingPending && host.pending()) host.dispatchPendingSignals()
    return 0
  }
  const allowed =
    sig === 0 && host.service.canProbe
      ? host.service.canProbe(host.pid, pid)
      : host.service.canSignal?.(host.pid, pid)
  if (allowed === false) return -ProcessErrno.PERM
  if (sig === 0 && allowed === true) return 0
  host.service.kill(pid, sig)
  host.afterJobControlAction()
  if (!host.landingPending && host.pending()) host.dispatchPendingSignals()
  return 0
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
  host.afterJobControlAction()
  if (!host.landingPending && host.pending()) host.dispatchPendingSignals()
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
