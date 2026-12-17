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

/**
 * The resource limits of every process of one root, except `RLIMIT_NOFILE`, which the filesystem
 * kernel keeps beside the descriptor table. Keyed by logical PID, so exec keeps a process's
 * limits. A process that never changed a limit has no entry and reads the defaults.
 */
export class OwnerLimits {
  readonly #processes = new Map<number, Map<Resource, ResourceLimit>>()

  /** The limit of `resource` for `logicalPid`. */
  get(logicalPid: number, resource: Resource): ResourceLimit {
    return this.#processes.get(logicalPid)?.get(resource) ?? defaultLimit(resource)
  }

  /**
   * `prlimit` of the caller's own process: with `next`, replace the limit under Linux's rule
   * (`INVAL` for `cur > max` or an unknown resource, `PERM` for a rising hard limit). Returns the
   * limit before the call.
   */
  exchange(logicalPid: number, resource: number, next?: ResourceLimit): ResourceLimit {
    if (!isResource(resource) || resource === Resource.NOFILE)
      throw new ProcessError(ProcessErrno.INVAL, "unknown resource")
    const previous = this.get(logicalPid, resource)
    if (!next) return previous
    const refusal = limitChangeRefusal(resource, previous, next)
    if (refusal === LimitRefusal.INVALID)
      throw new ProcessError(ProcessErrno.INVAL, "soft limit is above the hard limit")
    if (refusal === LimitRefusal.NOT_PERMITTED)
      throw new ProcessError(ProcessErrno.PERM, "hard limit cannot rise")
    let limits = this.#processes.get(logicalPid)
    if (!limits) {
      limits = new Map()
      this.#processes.set(logicalPid, limits)
    }
    limits.set(resource, next)
    return previous
  }

  /** A spawned or forked child starts with its parent's limits. */
  inherit(parentLogicalPid: number, childLogicalPid: number): void {
    const parent = this.#processes.get(parentLogicalPid)
    if (parent) this.#processes.set(childLogicalPid, new Map(parent))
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
  const previous = image.root.limits.exchange(logicalPid, frame.resource, frame.next)
  return { result: 0, replyPayload: encodeLimitReply(previous) }
}
