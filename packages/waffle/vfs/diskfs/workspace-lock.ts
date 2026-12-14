import { objectFreeze } from "../../proc/intrinsics/core.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { classifyWebLockError, requireWebLocks } from "./storage-availability.js"

/** What opening a workspace does when another owner holds its lock. */
export const WorkspaceBusy = objectFreeze({
  ERROR: "error",
  WAIT: "wait",
} as const)
export type WorkspaceBusy = (typeof WorkspaceBusy)[keyof typeof WorkspaceBusy]

/**
 * The workspace's exclusive cross-tab Web Lock. Every owner of a workspace takes it,
 * so one busy check sees them all.
 */
const WORKSPACE_LOCK_PREFIX = "waffle-diskfs-lock-"
export const workspaceLockName = (workspace: string): string =>
  `${WORKSPACE_LOCK_PREFIX}${workspace}`

/** Canonical `VolumeId` shared by kernel mounts, workspace sessions, and takeover receipts. */
export const diskVolumeId = (workspace: string): string => `diskfs:${workspace}`

/**
 * Every workspace an owner of this origin holds exclusively now. A shared hold is a probe asking
 * whether the workspace is free, never an owner. Requests no lock. A query the browser denies
 * fails `STORAGE_UNAVAILABLE`, any other failure `EIO`.
 */
export async function heldWorkspaceLocks(): Promise<ReadonlySet<string>> {
  const locks = requireWebLocks("Web Locks API is unavailable for workspace liveness")
  let snapshot: LockManagerSnapshot
  try {
    snapshot = await locks.query()
  } catch (error) {
    const unavailable = classifyWebLockError(error, "Web Locks query is unavailable")
    if (unavailable) throw unavailable
    throw new VfsErrnoError(Errno.EIO, `Web Locks query failed: ${String(error)}`)
  }
  const { held = [] } = snapshot
  return new Set(
    held.flatMap((lock) =>
      lock.mode === "exclusive" && lock.name?.startsWith(WORKSPACE_LOCK_PREFIX)
        ? [lock.name.slice(WORKSPACE_LOCK_PREFIX.length)]
        : [],
    ),
  )
}

/**
 * Hold `workspace`'s lock until the returned release runs. `WorkspaceBusy.ERROR` fails EBUSY at
 * once; `WorkspaceBusy.WAIT` waits until `signal` aborts, then rejects with its reason.
 * Missing or denied Web Locks fails closed with `StorageUnavailableError`.
 */
export function acquireWorkspaceLock(
  workspace: string,
  onBusy: WorkspaceBusy,
  signal: AbortSignal | undefined,
): Promise<() => void> {
  let locks: LockManager
  try {
    locks = requireWebLocks("Web Locks API is required for exclusive workspace ownership")
  } catch (error) {
    return Promise.reject(error as Error)
  }
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise<() => void>((resolve, reject) => {
    void locks
      .request(workspaceLockName(workspace), lockOptions(onBusy, signal), (lock) => {
        if (!lock) {
          reject(new VfsErrnoError(Errno.EBUSY, "Workspace is open in another owner"))
          return
        }
        return new Promise<void>((release) => {
          resolve(release)
        })
      })
      .catch((error: unknown) => {
        const unavailable = classifyWebLockError(error, "Workspace Web Lock is unavailable")
        reject(unavailable ?? error)
      })
  })
}

/** Web Locks refuses `ifAvailable` with `signal`: only a waiting request is abortable. */
function lockOptions(onBusy: WorkspaceBusy, signal: AbortSignal | undefined): LockOptions {
  if (onBusy === WorkspaceBusy.ERROR) return { mode: "exclusive", ifAvailable: true }
  return signal ? { mode: "exclusive", signal } : { mode: "exclusive" }
}
