import {
  defaultLimit,
  isResource,
  LimitRefusal,
  limitChangeRefusal,
  MAIN_THREAD_TASKS,
  PROCESS_TASK_MAX,
  Resource,
  softLimitCount,
  type ResourceLimit,
} from "../../../core/control/resource-limits.js"
import { directoryState } from "../../directory.js"
import { ProcessErrno, ProcessError } from "../../types.js"
import { encodeLimitReply, type DecodedLimitOwnerRequest } from "./codec.js"
import { checkImageCaller } from "../signals.js"
import type { OwnerImage } from "../spawn.js"

/** The limits one process changed; a resource without an entry has its default. */
export type ChangedLimits = ReadonlyMap<Resource, ResourceLimit>

/** A fork-to-exec child's own limits, until exec publishes it as a process. */
export interface ForkChildLimits {
  limits?: ChangedLimits
}

/**
 * Linux's `prlimit` rule against `limits`: the limit of `resource` before the call, or the error a
 * change to `next` gets (`INVAL` for `cur > max` or an unknown resource, `PERM` for a rising hard
 * limit).
 */
function checkedPrevious(
  limits: ChangedLimits | undefined,
  resource: number,
  next: ResourceLimit | undefined,
): { readonly resource: Resource; readonly previous: ResourceLimit } {
  if (!isResource(resource) || resource === Resource.NOFILE)
    throw new ProcessError(ProcessErrno.INVAL, "unknown resource")
  const previous = limits?.get(resource) ?? defaultLimit(resource)
  const refusal = next ? limitChangeRefusal(resource, previous, next) : LimitRefusal.NONE
  if (refusal === LimitRefusal.INVALID)
    throw new ProcessError(ProcessErrno.INVAL, "soft limit is above the hard limit")
  if (refusal === LimitRefusal.NOT_PERMITTED)
    throw new ProcessError(ProcessErrno.PERM, "hard limit cannot rise")
  return { resource, previous }
}

/**
 * The resource limits of every process of one root, except `RLIMIT_NOFILE`, which the filesystem
 * kernel keeps beside the descriptor table. Keyed by logical PID, so exec keeps a process's
 * limits. A process that never changed a limit has no entry and reads the defaults.
 */
export class OwnerLimits {
  readonly #processes = new Map<number, ChangedLimits>()

  /** The limit of `resource` for `logicalPid`. */
  get(logicalPid: number, resource: Resource): ResourceLimit {
    return this.#processes.get(logicalPid)?.get(resource) ?? defaultLimit(resource)
  }

  /**
   * `prlimit` of the caller's own process: with `next`, replace the limit. Returns the limit
   * before the call.
   */
  exchange(logicalPid: number, resource: number, next?: ResourceLimit): ResourceLimit {
    const limits = this.#processes.get(logicalPid)
    const { resource: known, previous } = checkedPrevious(limits, resource, next)
    if (next) this.#processes.set(logicalPid, new Map(limits).set(known, next))
    return previous
  }

  /**
   * `prlimit` of a fork-to-exec child, which runs on its parent's image: it reads its parent's
   * limits until it changes one, and keeps its changes in `child`.
   */
  exchangeForkChild(
    child: ForkChildLimits,
    parentLogicalPid: number,
    resource: number,
    next?: ResourceLimit,
  ): ResourceLimit {
    const limits = child.limits ?? this.#processes.get(parentLogicalPid)
    const { resource: known, previous } = checkedPrevious(limits, resource, next)
    if (next) child.limits = new Map(limits).set(known, next)
    return previous
  }

  /** The limits `logicalPid` changed, as of now: a later change leaves what this returned alone. */
  snapshot(logicalPid: number): ChangedLimits | undefined {
    return this.#processes.get(logicalPid)
  }

  /** A spawned or forked child starts with `limits`, its parent's `snapshot`. */
  adopt(childLogicalPid: number, limits: ChangedLimits | undefined): void {
    if (limits) this.#processes.set(childLogicalPid, limits)
    else this.#processes.delete(childLogicalPid)
  }

  /**
   * How many secondary threads `logicalPid` may run at once: its `RLIMIT_NPROC` soft limit less
   * the main thread, within the kernel's per-process cap.
   */
  threadLimit(logicalPid: number): number {
    const tasks = softLimitCount(this.get(logicalPid, Resource.NPROC), PROCESS_TASK_MAX)
    return Math.max(0, tasks - MAIN_THREAD_TASKS)
  }

  /** Drop the limits of processes no longer alive. */
  reconcileDeadProcesses(liveLogicalPids: ReadonlySet<number>): void {
    for (const logicalPid of this.#processes.keys()) {
      if (!liveLogicalPids.has(logicalPid)) this.#processes.delete(logicalPid)
    }
  }
}

/** Serve `PRLIMIT` for the calling image's process, while that image is current and alive. */
export function serveLimitOwnerRequest(
  image: OwnerImage,
  frame: DecodedLimitOwnerRequest,
): { readonly result: number; readonly replyPayload: Uint8Array } {
  checkImageCaller(image)
  const logicalPid = directoryState(image.handle).processIdentity.pid
  const { limits } = image.root
  const child = image.forkReservation
  const previous = child
    ? limits.exchangeForkChild(child, logicalPid, frame.resource, frame.next)
    : limits.exchange(logicalPid, frame.resource, frame.next)
  return { result: 0, replyPayload: encodeLimitReply(previous) }
}
