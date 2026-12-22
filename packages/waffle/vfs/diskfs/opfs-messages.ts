import type { StorageErrorDetail } from "../runtime-error.js"

/** Page to I/O Worker. A trim can arrive before the kernel sends OPEN. */
export const OpfsMessage = {
  ATTACH: "attach-port",
  TRIM_HANDLES: "trim-handles",
  /** Nothing was released. A later request may retry once volume identity can be checked. */
  TRIM_DEFERRED: "trim-deferred",
  FAULTED: "volume-faulted",
  FAULT_OBSERVED: "fault-observed",
  /** I/O Worker to its disk: a sync handle open found its file held and is waiting. */
  HANDOFF_WAIT: "handoff-wait",
  /** I/O Worker to its disk: a storage call finished inside a request that is still running. */
  PROGRESS: "storage-progress",
  /** Disk to I/O Worker, outside the request FIFO: stop every handoff wait, now and later. */
  HANDOFF_ABORT: "handoff-abort",
  RETIRE: "retire",
  RETIRED: "retired",
  /** Page to kernel: the I/O Worker's stop cannot be proven, so its handles may still be open. */
  UNPROVEN: "unproven",
  LOST: "lost",
  UNAVAILABLE: "unavailable",
} as const

export type OpfsTrimReply = boolean | typeof OpfsMessage.TRIM_DEFERRED

export interface OpfsTrim {
  readonly type: typeof OpfsMessage.TRIM_HANDLES
  readonly newCap: number
}

export type OpfsNotice =
  | { readonly type: typeof OpfsMessage.FAULTED; readonly message: string }
  | { readonly type: typeof OpfsMessage.HANDOFF_WAIT; readonly detail: StorageErrorDetail }
  | { readonly type: typeof OpfsMessage.PROGRESS }

/** What a disk sends its I/O Worker besides requests. */
export type OpfsDiskSignal =
  | { readonly type: typeof OpfsMessage.FAULT_OBSERVED }
  | { readonly type: typeof OpfsMessage.HANDOFF_ABORT }

/**
 * How long an I/O Worker works on one request before a finished storage call is worth a message.
 * Requests on a fast disk end sooner and send none.
 */
export const OPFS_PROGRESS_MS = 100

export const META_ONLY_OPFS_HANDLES = 1
export const MIN_RUNTIME_OPFS_HANDLES = 2
export const MAX_RUNTIME_OPFS_HANDLES = 64
export const DEFAULT_RUNTIME_OPFS_HANDLES = 32
/**
 * How long each sync handle open waits out another handle on its file once the workspace lock is
 * held, unless the opener sets its own budget.
 */
export const DEFAULT_HANDOFF_TIMEOUT_MS = 20_000
/**
 * How long the page waits for an I/O Worker to answer a handle trim: flushing and closing a full
 * pool of dirty handles, plus message delivery. A Worker that stays silent keeps its whole grant.
 */
export const OPFS_QUEUE_WAIT_MS = 10_000
