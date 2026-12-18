import {
  DEFAULT_FILE_LIMIT,
  LimitRefusal,
  limitChangeRefusal,
  Resource,
  softLimitCount,
  type ResourceLimit,
} from "../../core/control/resource-limits.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ProcessFdEntry, ProcessFdTable } from "./ofd.js"
import { isKernelEventResource, OfdResourceKind } from "./ofd-resource-kind.js"
import { MAX_OPEN_FDS_PER_PROCESS } from "./slot-table.js"

/** Validate a requested placement without taking references or allocating slots. */
export function selectForClone(
  source: ProcessFdTable,
  fds: readonly number[],
  options: {
    readonly expectedIncarnations?: readonly number[]
    readonly targets?: readonly number[]
  },
  limit = MAX_OPEN_FDS_PER_PROCESS,
): { entries: ProcessFdEntry[]; targets: readonly number[] } {
  const targets = targetsForClone(fds, options.targets, limit)
  const expectedIncarnations = options.expectedIncarnations
  const entries = fds.map((fd, index) => {
    const entry = source.require(fd)
    const expectedInc = expectedIncarnations?.[index]
    if (expectedInc !== undefined && expectedInc !== 0 && entry.slotIncarnation !== expectedInc) {
      throw new VfsErrnoError(Errno.EBADF, `Descriptor ${fd} slot incarnation mismatch`)
    }
    if (!exportsBySlot(source, entry)) {
      throw new VfsErrnoError(Errno.EBADF, `Bad file descriptor ${fd}`)
    }
    return entry
  })
  return { entries, targets }
}

/** Where a clone puts each of `fds`: at its entry in `targets`, or at `0..n-1` without them. */
export function targetsForClone(
  fds: readonly number[],
  requested: readonly number[] | undefined,
  limit = MAX_OPEN_FDS_PER_PROCESS,
): readonly number[] {
  if (fds.length > limit) {
    throw new VfsErrnoError(Errno.EMFILE, "Process file descriptor limit reached")
  }
  const targets = requested ?? Array.from(fds, (_fd, index) => index)
  requireDistinctTargets(targets, fds.length)
  return targets
}

/** Refuse spawn targets that are not one distinct non-negative fd per cloned entry. */
function requireDistinctTargets(targets: readonly number[], count: number): void {
  if (targets.length !== count) {
    throw new VfsErrnoError(Errno.EINVAL, "Spawn targets do not match the cloned descriptors")
  }
  const seen = new Set<number>()
  for (let index = 0; index < targets.length; index++) {
    const target = targets[index]!
    if (!Number.isInteger(target) || target < 0 || seen.has(target)) {
      throw new VfsErrnoError(Errno.EINVAL, `Invalid spawn target descriptor ${target}`)
    }
    seen.add(target)
  }
}

/**
 * Whether a spawn or exec may clone `entry` by its slot: a VFS, socket, kernel event FD, ring-held,
 * or FIFO description. Any other endpoint reaches a child only through the lane that bound it.
 */
export function exportsBySlot(source: ProcessFdTable, entry: ProcessFdEntry): boolean {
  const res = entry.ofd.resource
  if (
    res.kind === OfdResourceKind.VFS ||
    res.kind === OfdResourceKind.PATH ||
    res.kind === OfdResourceKind.SOCKET_END ||
    isKernelEventResource(res)
  ) {
    return true
  }
  return source.relaysBySlot(entry.ofd)
}

/**
 * A process's `RLIMIT_NOFILE`, kept beside the descriptor table it bounds and shared by its
 * threads. New descriptors stay below the soft limit; descriptors already above a lowered limit
 * stay open, as on Linux.
 */
export class OpenFileLimit {
  #limit: ResourceLimit = DEFAULT_FILE_LIMIT
  /** The soft limit as a plain number, for the descriptor allocator. */
  #end = MAX_OPEN_FDS_PER_PROCESS

  get limit(): ResourceLimit {
    return this.#limit
  }

  /** `setrlimit(RLIMIT_NOFILE)`: replace the limit under Linux's rule; returns the previous one. */
  exchange(next: ResourceLimit): ResourceLimit {
    const refusal = limitChangeRefusal(Resource.NOFILE, this.#limit, next)
    if (refusal === LimitRefusal.INVALID)
      throw new VfsErrnoError(Errno.EINVAL, "RLIMIT_NOFILE soft limit is above its hard limit")
    if (refusal === LimitRefusal.NOT_PERMITTED)
      throw new VfsErrnoError(Errno.EPERM, "RLIMIT_NOFILE hard limit cannot rise")
    const previous = this.#limit
    this.inherit(next)
    return previous
  }

  /** A new process's limit: a spawned or forked child's parent's, an exec successor's source's. */
  inherit(limit: ResourceLimit): void {
    this.#limit = limit
    this.#end = softLimitCount(limit, MAX_OPEN_FDS_PER_PROCESS)
  }

  /** The first number a new descriptor may not take in a table of `capacity` descriptors. */
  end(capacity: number): number {
    return Math.min(this.#end, capacity)
  }
}
