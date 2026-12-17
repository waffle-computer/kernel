import {
  isResource,
  Resource,
  RLIMIT_RECORD_BYTES,
  type ResourceLimit,
} from "../../core/control/resource-limits.js"
import { ENOSYS } from "../../core/control/errno.js"
import type { FileSystem } from "../../core/filesystem.js"
import { bigIntAsUintN, dataViewGetBigInt64, dataViewSetBigInt64 } from "../intrinsics.js"
import { ProcessErrno } from "../types.js"

const U64_BITS = 64
const RECORD_MAX_OFFSET = 8

/** The process owner's half of `prlimit`: every resource but `RLIMIT_NOFILE`. */
export interface LimitService {
  /**
   * Exchange the caller's own limit of `resource` (`pid` names the caller): with `next`, replace
   * it first. Returns the limit before the call; throws a `ProcessError`.
   */
  prlimit?(pid: number, resource: number, next?: ResourceLimit): ResourceLimit
}

export interface PrlimitHost {
  /** The caller's process ID, as `getpid` reports it. */
  readonly guestPid: () => number
  /** The process the service acts for. */
  readonly pid: number
  readonly service: LimitService
  readonly fs: Pick<FileSystem, "exchangeFileLimit">
  /** A fork-to-exec child, running on its parent's owner record until it execs. */
  readonly inChildMode: () => boolean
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
  if (!isResource(resource)) return -ProcessErrno.INVAL
  if (pid !== 0 && pid !== host.guestPid()) return -ProcessErrno.PERM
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

function readRecord(view: DataView): ResourceLimit {
  return {
    cur: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, 0, true)),
    max: bigIntAsUintN(U64_BITS, dataViewGetBigInt64(view, RECORD_MAX_OFFSET, true)),
  }
}

function writeRecord(view: DataView, limit: ResourceLimit): void {
  dataViewSetBigInt64(view, 0, limit.cur, true)
  dataViewSetBigInt64(view, RECORD_MAX_OFFSET, limit.max, true)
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
  // Between fork and exec the child has no owner record of its own. Its limits are the parked
  // parent's, so a read answers from the parent; a change has nowhere to live until exec.
  if (host.inChildMode() && next) return ENOSYS
  return host.service.prlimit(host.pid, resource, next)
}
