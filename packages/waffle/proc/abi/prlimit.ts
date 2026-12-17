import {
  isResource,
  Resource,
  RLIMIT_MAX_OFFSET,
  RLIMIT_RECORD_BYTES,
  type ResourceLimit,
} from "../../core/control/resource-limits.js"
import { ENOSYS } from "../../core/control/errno.js"
import type { FileSystem } from "../../core/filesystem.js"
import { bigIntAsUintN, dataViewGetBigInt64, dataViewSetBigInt64 } from "../intrinsics.js"
import { ProcessErrno } from "../types.js"

const U64_BITS = 64

/** The process owner's half of `prlimit`: every resource but `RLIMIT_NOFILE`. */
export interface LimitService {
  /**
   * Exchange the caller's own limit of `resource` (`pid` names the caller): with `next`, replace
   * it first. Returns the limit before the call; throws a `ProcessError`.
   */
  prlimit?(pid: number, resource: number, next?: ResourceLimit): ResourceLimit
  /** The session of `pid` as the caller `callerPid` sees it; throws `SRCH` for no such process. */
  getsid?(callerPid: number, pid: number): number
}

export interface PrlimitHost {
  /** The caller's process ID, as `getpid` reports it. */
  readonly guestPid: () => number
  /** The process the service acts for. */
  readonly pid: number
  readonly service: LimitService
  readonly fs: Pick<FileSystem, "exchangeFileLimit">
  /** A view of guest memory; a span outside it throws `EFAULT`. */
  readonly view: (ptr: number, length: number) => DataView
}

/**
 * `runtime_proc.prlimit(pid, resource, new_ptr, old_ptr)`: Linux's `prlimit64` on the caller's
 * own process. `RLIMIT_NOFILE` goes to the filesystem kernel, which keeps it beside the
 * descriptor table; the rest go to the process owner. Both spans are checked before anything
 * changes, so a refused or faulting call changes nothing. Returns 0 or a negative errno.
 */
export function runPrlimit(
  host: PrlimitHost,
  pid: number,
  resource: number,
  newPtr: number,
  oldPtr: number,
): number {
  if (pid !== 0 && pid !== host.guestPid()) return -otherProcessErrno(host, pid)
  if (!isResource(resource)) return -ProcessErrno.INVAL
  const next = newPtr === 0 ? undefined : readRecord(host.view(newPtr, RLIMIT_RECORD_BYTES))
  const out = oldPtr === 0 ? undefined : host.view(oldPtr, RLIMIT_RECORD_BYTES)
  const previous =
    resource === Resource.NOFILE
      ? exchangeFileLimit(host, next)
      : exchangeOwnerLimit(host, resource, next)
  if (typeof previous === "number") return -previous
  if (out) writeRecord(out, previous)
  return 0
}

/** `PERM` for another live process, whose limits Waffle does not let a process reach; else `SRCH`. */
function otherProcessErrno(host: PrlimitHost, pid: number): number {
  if (pid < 0 || !host.service.getsid) return ProcessErrno.SRCH
  host.service.getsid(host.pid, pid)
  return ProcessErrno.PERM
}

function readRecord(view: DataView): ResourceLimit {
  return {
    cur: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, 0, true)),
    max: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, RLIMIT_MAX_OFFSET, true)),
  }
}

function writeRecord(view: DataView, limit: ResourceLimit): void {
  dataViewSetBigInt64(view, 0, limit.cur, true)
  dataViewSetBigInt64(view, RLIMIT_MAX_OFFSET, limit.max, true)
}

function exchangeFileLimit(
  host: PrlimitHost,
  next: ResourceLimit | undefined,
): ResourceLimit | number {
  if (!host.fs.exchangeFileLimit) return ENOSYS
  return host.fs.exchangeFileLimit(next)
}

function exchangeOwnerLimit(
  host: PrlimitHost,
  resource: Resource,
  next: ResourceLimit | undefined,
): ResourceLimit | number {
  if (!host.service.prlimit) return ENOSYS
  return host.service.prlimit(host.pid, resource, next)
}
