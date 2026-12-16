import type { StorageErrorDetail } from "../runtime-error.js"

/** Page to I/O Worker. A trim can arrive before the kernel sends OPEN. */
export const OpfsMessage = {
  ATTACH: "attach-port",
  TRIM_HANDLES: "trim-handles",
  FAULTED: "volume-faulted",
  FAULT_OBSERVED: "fault-observed",
  /** I/O Worker to its disk: a sync handle open found its file held and is waiting. */
  HANDOFF_WAIT: "handoff-wait",
  /** Disk to I/O Worker, outside the request FIFO: stop every handoff wait, now and later. */
  HANDOFF_ABORT: "handoff-abort",
  STARTED: "close-started",
  PROGRESS: "close-progress",
  RETIRE: "retire",
  RETIRED: "retired",
  LOST: "lost",
  UNAVAILABLE: "unavailable",
} as const

export interface OpfsTrim {
  readonly type: typeof OpfsMessage.TRIM_HANDLES
  readonly newCap: number
}

export type OpfsNotice =
  | { readonly type: typeof OpfsMessage.FAULTED; readonly message: string }
  | { readonly type: typeof OpfsMessage.STARTED | typeof OpfsMessage.PROGRESS; readonly id: number }
  | { readonly type: typeof OpfsMessage.HANDOFF_WAIT; readonly detail: StorageErrorDetail }

/** What a disk sends its I/O Worker besides requests. */
export type OpfsDiskSignal =
  | { readonly type: typeof OpfsMessage.FAULT_OBSERVED }
  | { readonly type: typeof OpfsMessage.HANDOFF_ABORT }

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
 * How long an I/O Worker may stay silent on a queued request: a full pool of dirty handles plus
 * message delivery. A closing disk restarts it on each close notice, so only a Worker that stops
 * reporting counts as hung; the close itself completes on the Worker's reply. A close aborts
 * handoff waits first.
 */
export const OPFS_QUEUE_WAIT_MS = 10_000
