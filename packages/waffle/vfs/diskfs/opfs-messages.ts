/** Page to I/O Worker. A trim can arrive before the kernel sends OPEN. */
export const OpfsMessage = {
  ATTACH: "attach-port",
  TRIM_HANDLES: "trim-handles",
  FAULTED: "volume-faulted",
  FAULT_OBSERVED: "fault-observed",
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

export const META_ONLY_OPFS_HANDLES = 1
export const MIN_RUNTIME_OPFS_HANDLES = 2
export const MAX_RUNTIME_OPFS_HANDLES = 64
export const DEFAULT_RUNTIME_OPFS_HANDLES = 32
// Allow for the metadata handoff window, a full pool of dirty handles and message delivery.
export const OPFS_QUEUE_WAIT_MS = 10_000
export const OPFS_CLOSE_GRACE_MS = 1_500
