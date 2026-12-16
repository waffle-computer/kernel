import { raceAbort } from "../diskfs/opfs-probe.js"
import { CatalogRowState, readCatalogEntry } from "../diskfs/workspace-catalog.js"
import { acquireWorkspaceLock, WorkspaceBusy } from "../diskfs/workspace-lock.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import { OPFS_VFS, VfsError } from "../runtime-error.js"
import { StorageBackend } from "../types.js"
import type { KernelWorkerInitConfig, KernelWorkerMountConfig } from "./protocol.js"

const MAX_WORKSPACE_ID_BYTES = 1024
const workspaceIdEncoder = new TextEncoder()

export function diskWorkspaceId(spec: KernelWorkerMountConfig): string {
  const id = spec.workspace ?? "waffle-workspace"
  if (
    id.length > MAX_WORKSPACE_ID_BYTES ||
    workspaceIdEncoder.encode(id).byteLength > MAX_WORKSPACE_ID_BYTES
  ) {
    throw new VfsErrnoError(
      Errno.ENAMETOOLONG,
      `Workspace ID exceeds ${MAX_WORKSPACE_ID_BYTES} UTF-8 bytes`,
    )
  }
  return id
}

/** Where a diskfs mount's volume lives, and whether the mount may format it. */
interface DiskTarget {
  readonly backend: "opfs" | "memory"
  readonly create: boolean
}

interface CheckedDiskTarget extends DiskTarget {
  readonly inCatalog: boolean
  readonly incompletePublication: boolean
}

/**
 * A workspace the catalog issued opens its existing OPFS volume only while the row is published:
 * `workspaces.create` alone formats one. A removed or unknown catalog id fails ENOENT. Only a
 * named root volume outside the catalog is formatted on mount.
 */
async function diskTarget(
  workspace: string,
  spec: KernelWorkerMountConfig,
): Promise<CheckedDiskTarget> {
  const entry = await readCatalogEntry(workspace)
  const row = entry?.row
  if (row?.state === CatalogRowState.DELETING || row?.state === CatalogRowState.DELETED) {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} was removed`)
  }
  if (row?.state === CatalogRowState.DRAFT) {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is still being created`)
  }
  if (entry) {
    return {
      backend: StorageBackend.OPFS,
      create: false,
      inCatalog: true,
      incompletePublication: entry.incompletePublication,
    }
  }
  if (spec.catalog) {
    throw new VfsErrnoError(Errno.ENOENT, `Workspace ${workspace} is not in the workspace catalog`)
  }
  return {
    backend: spec.backend ?? StorageBackend.OPFS,
    create: !spec.readOnly,
    inCatalog: false,
    incompletePublication: false,
  }
}

/**
 * Take the workspace lock for a mount the catalog allows. The first catalog read refuses an
 * unknown or removed workspace before the mount requests, or waits on, the lock. The second runs
 * under the lock, which `workspaces.remove` holds while it tombstones a row, so a removal can never
 * land between the check and the open. If the workspace has an incomplete `(active, draft)`
 * publication, complete publication under the lock before opening or fail closed. A refused
 * recheck or failed publication recovery releases the lock. `onLockWait` runs once if the mount
 * has to wait for another owner to release the lock.
 */
export async function lockEligibleDisk(
  workspace: string,
  spec: KernelWorkerMountConfig,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
  completePublication?: (workspace: string) => Promise<void>,
  onLockWait?: () => void,
): Promise<{ readonly target: DiskTarget; readonly releaseLock: (() => void) | undefined }> {
  await raceAbort(diskTarget(workspace, spec), cancelled, "Diskfs open cancelled")
  const releaseLock = await lockWorkspaceDisk(workspace, config, cancelled, onLockWait)
  try {
    let target = await raceAbort(diskTarget(workspace, spec), cancelled, "Diskfs open cancelled")
    const needsDurableProof = (target.inCatalog && !spec.readOnly) || target.incompletePublication
    if (needsDurableProof) {
      if (!completePublication) {
        throw new VfsErrnoError(
          Errno.EIO,
          `Workspace ${workspace} publication durability cannot be verified`,
        )
      }
      await raceAbort(completePublication(workspace), cancelled, "Diskfs open cancelled")
      target = await raceAbort(diskTarget(workspace, spec), cancelled, "Diskfs open cancelled")
      if (target.incompletePublication) {
        throw new VfsErrnoError(Errno.EIO, `Workspace ${workspace} publication remained incomplete`)
      }
    }
    return { target: { backend: target.backend, create: target.create }, releaseLock }
  } catch (error) {
    releaseLock()
    throw error
  }
}

/**
 * Hold the exclusive workspace Web Lock for a mount; fails closed with `StorageUnavailableError`
 * when Web Locks are missing or denied. The release is safe to call more than once.
 */
async function lockWorkspaceDisk(
  workspace: string,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
  onLockWait: (() => void) | undefined,
): Promise<() => void> {
  const release = await acquireDiskLock(workspace, config, cancelled, onLockWait)
  let released = false
  return () => {
    if (released) return
    released = true
    release()
  }
}

/**
 * The only producer of `WORKSPACE_BUSY`: another owner holds the workspace lock, refused at once
 * or still held when the reload grace ran out.
 */
function workspaceBusy(cause: unknown): VfsError {
  return new VfsError("WORKSPACE_BUSY", OPFS_VFS, "Workspace is open in another owner", { cause })
}

async function acquireDiskLock(
  workspace: string,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
  onLockWait: (() => void) | undefined,
): Promise<() => void> {
  if (config.onBusy === WorkspaceBusy.WAIT) {
    return waitForWorkspaceLock(workspace, cancelled, onLockWait)
  }
  const grace = config.reloadGraceMs ?? 0
  if (grace <= 0) {
    return acquireWorkspaceLock(workspace, WorkspaceBusy.ERROR, cancelled).catch(
      (error: unknown) => {
        throw isVfsErrnoError(error) && error.errno === Errno.EBUSY ? workspaceBusy(error) : error
      },
    )
  }
  const expired = AbortSignal.timeout(grace)
  try {
    return await waitForWorkspaceLock(
      workspace,
      AbortSignal.any([cancelled, expired]),
      onLockWait,
    )
  } catch (error) {
    if (cancelled.aborted || !expired.aborted) throw error
    throw workspaceBusy(error)
  }
}

/** With an `onLockWait` to tell, take a free lock at once and report a held one before waiting. */
async function waitForWorkspaceLock(
  workspace: string,
  signal: AbortSignal,
  onLockWait: (() => void) | undefined,
): Promise<() => void> {
  if (!onLockWait) return acquireWorkspaceLock(workspace, WorkspaceBusy.WAIT, signal)
  try {
    return await acquireWorkspaceLock(workspace, WorkspaceBusy.ERROR, signal)
  } catch (error) {
    if (!isVfsErrnoError(error) || error.errno !== Errno.EBUSY) throw error
  }
  onLockWait()
  return acquireWorkspaceLock(workspace, WorkspaceBusy.WAIT, signal)
}
