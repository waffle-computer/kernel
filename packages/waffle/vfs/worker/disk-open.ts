import { exitLockPrefix } from "../../core/lifetime.js"
import type { ExtentDisk } from "../diskfs/disk.js"
import { admitOnly, type LockRoot } from "../diskfs/lock-root.js"
import type { RootAdmission } from "../diskfs/opfs-layout.js"
import { pageOpfsControl, type OpfsExtentDisk } from "../diskfs/opfs-disk.js"
import { abortError, raceAbort } from "../diskfs/opfs-probe.js"
import { requireWebLocks } from "../diskfs/storage-availability.js"
import { CatalogRowState, readCatalogEntry } from "../diskfs/workspace-catalog.js"
import {
  acquireWorkspaceLock,
  strandWorkspaceLock,
  WorkspaceBusy,
  workspaceLockName,
} from "../diskfs/workspace-lock.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import {
  OPFS_VFS,
  OwnerLossReason,
  StorageUnavailableError,
  VfsError,
  type StorageErrorDetail,
} from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { StorageBackend } from "../types.js"
import type { PageRequests } from "./page-request.js"
import {
  KERNEL_LIFETIME,
  type KernelWorkerInitConfig,
  type KernelWorkerMountConfig,
} from "./protocol.js"
import type { ParkableStorage, WorkspaceLockHold } from "../ownership/storage-park.js"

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
  admit?: RootAdmission,
): Promise<CheckedDiskTarget> {
  const entry = await readCatalogEntry(workspace, admit)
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
 *
 * The reads under the lock also refuse one from before a clear of the site's data, by the root in
 * `lockRoot`. Without it, as for a volume that takes its lock again, only the volume's `OPEN` does.
 */
export async function lockEligibleDisk(
  workspace: string,
  spec: KernelWorkerMountConfig,
  config: KernelWorkerInitConfig,
  cancelled: AbortSignal,
  completePublication?: (workspace: string) => Promise<void>,
  onLockWait?: () => void,
  lockRoot?: LockRoot,
): Promise<{ readonly target: DiskTarget; readonly unlockDisk: (() => void) | undefined }> {
  await raceAbort(diskTarget(workspace, spec), cancelled, "Diskfs open cancelled")
  const noted = lockRoot && (await raceAbort(lockRoot.noted(), cancelled, "Diskfs open cancelled"))
  const admit = noted && admitOnly(noted)
  const unlockDisk = await lockWorkspaceDisk(workspace, config, cancelled, onLockWait)
  try {
    let target = await raceAbort(
      diskTarget(workspace, spec, admit),
      cancelled,
      "Diskfs open cancelled",
    )
    const needsDurableProof = (target.inCatalog && !spec.readOnly) || target.incompletePublication
    if (needsDurableProof) {
      if (!completePublication) {
        throw new VfsErrnoError(
          Errno.EIO,
          `Workspace ${workspace} publication durability cannot be verified`,
        )
      }
      await raceAbort(completePublication(workspace), cancelled, "Diskfs open cancelled")
      target = await raceAbort(
        diskTarget(workspace, spec, admit),
        cancelled,
        "Diskfs open cancelled",
      )
      if (target.incompletePublication) {
        throw new VfsErrnoError(Errno.EIO, `Workspace ${workspace} publication remained incomplete`)
      }
    }
    return { target: { backend: target.backend, create: target.create }, unlockDisk }
  } catch (error) {
    unlockDisk()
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
  return new VfsError(VfsErrorCode.WorkspaceBusy, OPFS_VFS, "Workspace is open in another owner", {
    cause,
  })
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
    return await waitForWorkspaceLock(workspace, AbortSignal.any([cancelled, expired]), onLockWait)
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

/**
 * How long a page that comes back waits for the Workers of a closed page to end. Desktop browsers
 * took 2 to 55 ms, also with a Worker in the middle of a long task. A slow phone may need several
 * times that. Only a Worker that hardly ends, or one of a page WebKit suspended, uses up the bound.
 */
const CLOSED_PAGE_GRACE_MS = 1_000

const KERNEL_EXIT_LOCK = exitLockPrefix(KERNEL_LIFETIME)

/**
 * Lock a parked volume's workspace again with `lock`, which fails `WORKSPACE_BUSY` when another
 * owner still holds it after the grace it is given. Another page that lives, or waits for the lock,
 * has taken the workspace over, so that fails at once. A closed page's Worker only has yet to
 * end: its lock is worth a short wait, and the token in `meta` then tells whether it wrote.
 */
export async function relockDisk<Locked>(
  workspace: string,
  cancelled: AbortSignal,
  lock: (reloadGraceMs: number) => Promise<Locked>,
): Promise<Locked> {
  try {
    return await lock(0)
  } catch (error) {
    if (!(error instanceof VfsError) || error.code !== VfsErrorCode.WorkspaceBusy) throw error
    const left = leftByClosedPage(workspace).catch(() => false)
    if (!(await raceAbort(left, cancelled, "Diskfs open cancelled"))) throw error
  }
  return lock(CLOSED_PAGE_GRACE_MS)
}

/**
 * Whether the workspace lock is free by now, or its holder is a kernel Worker whose page is gone.
 * A page keeps a request queued on its kernel Worker's exit lock for as long as both live. False
 * for a holder without such a lock, which tells nothing, and when somebody already waits for the
 * workspace, since that owner gets it next.
 */
async function leftByClosedPage(workspace: string): Promise<boolean> {
  const locks = requireWebLocks("Web Locks API is unavailable for workspace liveness")
  const { held = [], pending = [] } = await locks.query()
  const name = workspaceLockName(workspace)
  if (pending.some((lock) => lock.name === name)) return false
  const holder = held.find((lock) => lock.name === name)
  if (!holder) return true
  const exit = held.find(
    (lock) => lock.clientId === holder.clientId && lock.name?.startsWith(KERNEL_EXIT_LOCK),
  )
  return exit !== undefined && !pending.some((lock) => lock.name === exit.name)
}

/** A workspace disk under its exclusive lock, and how to close it and its I/O transport. */
export interface OpenedDisk {
  readonly disk: ExtentDisk
  readonly close: () => Promise<void>
  /** Fault a stalled I/O transport so `close()` does not queue behind a hung bootstrap read. */
  readonly abort?: (error: Error) => void
  /** The volume is mounted: later handoff waits are silent and end in `EIO`. */
  readonly endStartup?: () => void
  /** End the volume's handoff waits for good, failing them `ECANCELED`. */
  readonly abortHandoff?: () => void
  /** An OPFS volume can let go of its storage while it stays mounted. */
  readonly storage?: ParkableStorage
}

/** What opening an OPFS volume needs from the kernel that will own it. */
export interface OpfsVolumeHost {
  readonly page: PageRequests
  readonly ownerRuntimeId: number | undefined
  /** How long each sync handle open waits for a previous owner's handle on its file. */
  readonly handoffMs: number
  /** Tell the page the kernel took over the lease. */
  accept(leaseId: number): void
  /** Whether a mount that closes with `closeDisk` is already retiring. */
  retiring(closeDisk: () => Promise<void>): boolean
  /**
   * The volume's I/O Worker was lost while the volume was in use or opening, or, with
   * `storage-lost`, the volume's storage was cleared or replaced under it.
   */
  lost(error: Error, reason?: OwnerLossReason): void
}

/** One OPFS volume open: the workspace, its mount and the lock the kernel already holds. */
export interface OpfsVolumeOpen {
  readonly workspace: string
  readonly create: boolean
  readonly spec: KernelWorkerMountConfig
  readonly openSignal: AbortSignal
  readonly unlockDisk: (() => void) | undefined
  /** What the kernel noted before its first Web Lock: the volume opens in no other root. */
  readonly lockRoot: LockRoot
  readonly onHandoffWait: ((detail: StorageErrorDetail) => void) | undefined
}

/**
 * An OPFS volume holds the workspace Web Lock for as long as its disk is open, so every other
 * owner sees it busy. The disk takes over the lock the kernel already holds.
 */
export async function openOpfsVolume(
  host: OpfsVolumeHost,
  request: OpfsVolumeOpen,
): Promise<OpenedDisk> {
  const { workspace, create, spec, openSignal, unlockDisk, lockRoot, onHandoffWait } = request
  if (openSignal.aborted) throw abortError(openSignal, "OPFS open cancelled")
  const io = await host.page.volume(spec.opfs, openSignal)
  if (io.ownerRuntimeId !== host.ownerRuntimeId) {
    host.page.discard(io)
    throw new VfsErrnoError(Errno.EIO, "OPFS lease belongs to a different runtime")
  }
  const lost = new AbortController()
  const signal = AbortSignal.any([openSignal, lost.signal])
  let disk: OpfsExtentDisk | undefined
  let retiring = false
  // A lost I/O Worker fails the disk terminally. A running filesystem is fenced, unless the
  // volume had begun closing; during startup the mount, or else `init`, fails with the error.
  const onLost = (unavailable: boolean) => {
    const error = unavailable
      ? new StorageUnavailableError("OPFS storage or Web Locks permission was denied")
      : new VfsErrnoError(Errno.EIO, "OPFS I/O worker failed")
    lost.abort(error)
    disk?.fail(error)
    if (retiring || disk?.closing || host.retiring(closeDisk)) return
    host.lost(error)
  }
  const control = pageOpfsControl(io.opfsControl, onLost, () => {
    disk?.markRetired()
  })
  const close = async () => {
    retiring = true
    try {
      await disk?.close()
    } finally {
      io.opfsPort.close()
      // A stop the page cannot prove strands the lock: it stays held until this Worker exits.
      await control.retire().catch((error: unknown) => {
        strandWorkspaceLock(workspace)
        throw error
      })
    }
  }
  const lock: WorkspaceLockHold = { release: unlockDisk }
  let closing: Promise<void> | undefined
  // The volume's one close, whoever asks first: the lock goes only once the page has proven the
  // I/O Worker, and with it every handle on the volume, stopped.
  const closeDisk = () =>
    (closing ??= close().finally(() => {
      lock.release?.()
      lock.release = undefined
    }))
  // The I/O Worker found the volume's storage gone. Close the volume so its I/O Worker stops, its
  // handles on the old files go with it and the lock follows, then report the loss unless the
  // volume was already closing.
  const onStorageLost = (error: Error) => {
    const closingAlready = retiring || disk?.closing === true || host.retiring(closeDisk)
    void closeDisk().catch(() => {})
    if (!closingAlready) host.lost(error, OwnerLossReason.StorageLost)
  }
  try {
    host.accept(io.leaseId)
    if (signal.aborted) throw abortError(signal, "OPFS open cancelled")
    const { OpfsExtentDisk } = await import("../diskfs/opfs-disk.js")
    if (signal.aborted) throw abortError(signal, "OPFS open cancelled")
    const noted = await raceAbort(lockRoot.noted(), signal, "OPFS open cancelled")
    disk = await OpfsExtentDisk.open({
      port: io.opfsPort,
      maxHandles: io.maxHandles,
      dirName: workspace,
      lockRoot: noted,
      incarnation: 1,
      create,
      ...(spec.readOnly !== undefined ? { readOnly: spec.readOnly } : {}),
      handoffMs: host.handoffMs,
      ...(onHandoffWait ? { onHandoffWait } : {}),
      onStorageLost,
      signal,
    })
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
  return {
    disk,
    close: closeDisk,
    abort: (error) => disk?.fail(error),
    endStartup: () => disk?.endStartup(),
    abortHandoff: () => disk?.abortHandoff(),
    storage: { disk, lock, close: closeDisk },
  }
}
