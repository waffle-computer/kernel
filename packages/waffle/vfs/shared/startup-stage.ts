import { objectFreeze } from "../../proc/intrinsics/core.js"

/** Where a filesystem startup is, as reported to a `RuntimeStartupObserver`. */
export const RuntimeStartupStage = objectFreeze({
  Opening: "opening",
  /** Another owner holds the workspace lock, and the mount waits for it. */
  LockWaiting: "lock-waiting",
  LockAcquired: "lock-acquired",
  /** An OPFS file is still held by a previous owner's handle, and the mount waits it out. */
  StorageHandoff: "storage-handoff",
  /** The workspace volume is mounted. */
  StorageReady: "storage-ready",
  Ready: "ready",
  Failed: "failed",
} as const)
export type RuntimeStartupStage = (typeof RuntimeStartupStage)[keyof typeof RuntimeStartupStage]
