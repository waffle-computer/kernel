/**
 * POSIX resource limits (`getrlimit`, `setrlimit`, `prlimit`): the resource numbers, the defaults
 * Waffle reports and the one rule both owners apply to a change. `RLIMIT_NOFILE` lives in the
 * filesystem kernel beside the descriptor table it bounds; every other resource lives in the
 * process owner. See docs/host-abi.md#resource-limits.
 */
import { MAX_PROCESS_THREADS } from "./thread-limits.js"
import { RUNTIME_FD_BASE } from "../fd-numbering.js"

/** Linux's resource numbers, as musl's `<sys/resource.h>` defines them. */
export const Resource = Object.freeze({
  CPU: 0,
  FSIZE: 1,
  DATA: 2,
  STACK: 3,
  CORE: 4,
  RSS: 5,
  NPROC: 6,
  NOFILE: 7,
  MEMLOCK: 8,
  AS: 9,
  LOCKS: 10,
  SIGPENDING: 11,
  MSGQUEUE: 12,
  NICE: 13,
  RTPRIO: 14,
  RTTIME: 15,
} as const)
export type Resource = (typeof Resource)[keyof typeof Resource]

/** `RLIM_NLIMITS`: a resource at or above it is `EINVAL`. */
const RESOURCE_COUNT = 16

/** `RLIM_INFINITY`: no limit. */
export const RLIM_INFINITY = 0xffff_ffff_ffff_ffffn

/** One resource's soft (`cur`) and hard (`max`) limit, each a u64 or `RLIM_INFINITY`. */
export interface ResourceLimit {
  readonly cur: bigint
  readonly max: bigint
}

/** Linux's `struct rlimit64` in guest memory: `cur` then `max`, little-endian u64 each. */
export const RLIMIT_RECORD_BYTES = 16
export const RLIMIT_MAX_OFFSET = 8

const UNLIMITED: ResourceLimit = Object.freeze({ cur: RLIM_INFINITY, max: RLIM_INFINITY })

/**
 * `RLIMIT_NOFILE`'s default and its highest hard limit: the descriptor table's capacity, every
 * guest descriptor below the runtime band (`MAX_OPEN_FDS_PER_PROCESS`).
 */
export const FILE_LIMIT_MAX = BigInt(RUNTIME_FD_BASE)
export const DEFAULT_FILE_LIMIT: ResourceLimit = Object.freeze({
  cur: FILE_LIMIT_MAX,
  max: FILE_LIMIT_MAX,
})

/** The main thread counts as one task, as Linux's `RLIMIT_NPROC` counts every task. */
export const MAIN_THREAD_TASKS = 1
/** The most tasks a process runs: the main thread plus every secondary it may run. */
export const PROCESS_TASK_MAX = MAIN_THREAD_TASKS + MAX_PROCESS_THREADS
/** `RLIMIT_NPROC`'s default. */
export const DEFAULT_TASK_LIMIT: ResourceLimit = Object.freeze({
  cur: BigInt(PROCESS_TASK_MAX),
  max: BigInt(PROCESS_TASK_MAX),
})

/** Whether `resource` names a limit Waffle knows. */
export function isResource(resource: number): resource is Resource {
  return Number.isInteger(resource) && resource >= 0 && resource < RESOURCE_COUNT
}

/** The limit a process starts with when nothing changed it. */
export function defaultLimit(resource: Resource): ResourceLimit {
  if (resource === Resource.NOFILE) return DEFAULT_FILE_LIMIT
  if (resource === Resource.NPROC) return DEFAULT_TASK_LIMIT
  return UNLIMITED
}

/** Why a limit change is refused; each owner reports it in its own errno numbering. */
export const LimitRefusal = Object.freeze({
  /** The change is allowed. */
  NONE: 0,
  /** `EINVAL`: the soft limit is above the hard limit. */
  INVALID: 1,
  /** `EPERM`: the hard limit would rise, which needs `CAP_SYS_RESOURCE`. */
  NOT_PERMITTED: 2,
} as const)
export type LimitRefusal = (typeof LimitRefusal)[keyof typeof LimitRefusal]

/**
 * Linux's `do_prlimit` rule for an unprivileged process: `cur` above `max` is invalid, and a hard
 * limit above the current one, or `RLIMIT_NOFILE` above the descriptor table (Linux's `nr_open`),
 * is not permitted.
 */
export function limitChangeRefusal(
  resource: Resource,
  current: ResourceLimit,
  next: ResourceLimit,
): LimitRefusal {
  if (next.cur > next.max) return LimitRefusal.INVALID
  if (resource === Resource.NOFILE && next.max > FILE_LIMIT_MAX) return LimitRefusal.NOT_PERMITTED
  if (next.max > current.max) return LimitRefusal.NOT_PERMITTED
  return LimitRefusal.NONE
}

/**
 * How many units a soft limit allows, capped at `ceiling`: `RLIM_INFINITY` and anything at or
 * above `ceiling` give `ceiling`.
 */
export function softLimitCount(limit: ResourceLimit, ceiling: number): number {
  return limit.cur >= BigInt(ceiling) ? ceiling : Number(limit.cur)
}

/** Read a `struct rlimit64` at `offset`. */
export function readLimitRecord(view: DataView, offset: number): ResourceLimit {
  return {
    cur: view.getBigUint64(offset, true),
    max: view.getBigUint64(offset + RLIMIT_MAX_OFFSET, true),
  }
}

/** Write `limit` as a `struct rlimit64` at `offset`. */
export function writeLimitRecord(view: DataView, offset: number, limit: ResourceLimit): void {
  view.setBigUint64(offset, limit.cur, true)
  view.setBigUint64(offset + RLIMIT_MAX_OFFSET, limit.max, true)
}
