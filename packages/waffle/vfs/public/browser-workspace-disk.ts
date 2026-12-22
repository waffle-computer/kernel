import { DiskfsDriver } from "../diskfs/engine.js"
import { CorruptDiskError, isAllZeroBytes, selectSuperblock } from "../diskfs/format.js"
import { OpfsExtentDisk, pageOpfsControl } from "../diskfs/opfs-disk.js"
import { retryHandoff } from "../diskfs/opfs-handoff.js"
import {
  runtimeOpfsIoHost,
  type OpfsIoHost,
  type OpfsOwner,
  type OpfsSource,
} from "../diskfs/opfs-io-host.js"
import { abortError, raceAbort } from "../diskfs/opfs-probe.js"
import { admitOnly } from "../diskfs/lock-root.js"
import { findStorageRoot, type RootAdmission } from "../diskfs/opfs-layout.js"
import {
  domErrorName,
  requireOpfsRoot,
  storageErrorDetail,
} from "../diskfs/storage-availability.js"
import { settled } from "../diskfs/storage-calls.js"
import {
  acquireWorkspaceLock,
  assertNotStranded,
  diskVolumeId,
  strandWorkspaceLock,
  unprovenStopError,
  WorkspaceBusy,
} from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  OPFS_VFS,
  StorageUnavailableError,
  UnsupportedFormatError,
  VfsError,
} from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { throwFailures } from "../shared/failures.js"
import { BLOCK_SIZE, DEFAULT_GUEST_GID, DEFAULT_GUEST_UID } from "../types.js"
import type { OpfsLease } from "../worker/protocol.js"
import type { WorkspaceId } from "./types.js"

export interface OpenWorkspaceDiskOptions {
  readonly create: boolean
  readonly readOnly: boolean
  readonly wait: boolean
  /** Withdraws the request while it waits for the workspace lock or OPFS open. */
  readonly signal?: AbortSignal
  /** True when the caller already holds the exclusive workspace Web Lock continuously. */
  readonly heldLock?: boolean
  /** Runs under the held exclusive workspace lock BEFORE reserving any OPFS disk handle permits. */
  readonly beforeOpen?: () => Promise<void>
  readonly host?: OpfsIoHost
  readonly source?: OpfsSource
}

export interface OpenedWorkspaceDisk {
  readonly driver: DiskfsDriver
  /**
   * Release the driver, stop the I/O Worker, whose exit frees every OPFS handle on the volume, and
   * release any lock taken here. A stop that cannot be proven rejects and keeps the lock.
   */
  close(): Promise<void>
}

interface RawOpfsLease {
  readonly disk: OpfsExtentDisk
  /**
   * End the disk and stop its I/O Worker, whose exit frees every handle on the volume. Rejects when
   * the stop cannot be proven, after stranding the workspace's lock: the handles may still be open.
   */
  close(): Promise<void>
}

/**
 * What a failed open throws once its I/O Worker was stopped: `error`, or, when that stop could not
 * be proven, both errors, so no caller mistakes the volume for one it may erase or let go of.
 */
async function afterClose(
  error: unknown,
  close: (() => Promise<void>) | undefined,
): Promise<unknown> {
  const stop = await close?.().then(
    () => undefined,
    (failure: unknown) => failure,
  )
  if (stop === undefined) return error
  return new AggregateError([error, stop], "OPFS open failed, and its I/O Worker stop is unproven")
}

/** Start an I/O Worker and get its handles. An abort ends a wait for them and stops the Worker. */
async function openLease(
  owner: OpfsOwner,
  { metaOnly, signal }: { readonly metaOnly?: boolean; readonly signal?: AbortSignal },
): Promise<OpfsLease> {
  const opening = metaOnly ? owner.openMetadataOnly() : owner.open()
  try {
    return await raceAbort(opening, signal, "OPFS open cancelled")
  } catch (error) {
    // The Worker opened nothing yet, so nobody waits for the proof of its exit.
    void Promise.resolve()
      .then(() => owner.stop(false))
      .catch(() => {})
    throw error
  }
}

async function openRawOpfsDisk(
  id: WorkspaceId,
  options: {
    readonly create: boolean
    readonly readOnly: boolean
    readonly metaOnly?: boolean
    readonly signal?: AbortSignal
    readonly host: OpfsIoHost
    readonly source: OpfsSource
  },
): Promise<RawOpfsLease> {
  assertNotStranded(id)
  const owner = options.host.owner(options.source)
  const lease = await openLease(owner, options)
  const lost = new AbortController()
  const combined = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal
  let disk: OpfsExtentDisk | undefined
  const onLost = (unavailable: boolean): void => {
    const error = unavailable
      ? new StorageUnavailableError("OPFS storage or Web Locks permission was denied")
      : new VfsErrnoError(Errno.EIO, "OPFS I/O worker failed")
    lost.abort(error)
    disk?.fail(error)
  }
  pageOpfsControl(lease.opfsControl, onLost)
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    // A lost disk already failed every request it had; ending it adds nothing to report.
    await disk?.close().catch(() => {})
    // A Worker that already exited left the owner, which then closes neither port.
    lease.opfsPort.close()
    lease.opfsControl.close()
    // This page owns the Worker: stop it directly and wait for the proof of its exit.
    try {
      await owner.stop(false)
    } catch (error) {
      strandWorkspaceLock(id)
      throw unprovenStopError(error)
    }
  }
  try {
    if (combined.aborted) throw abortError(combined, "OPFS open cancelled")
    disk = await OpfsExtentDisk.open({
      port: lease.opfsPort,
      maxHandles: lease.maxHandles,
      dirName: id,
      incarnation: 1,
      create: options.create,
      readOnly: options.readOnly,
      handoffMs: options.host.handoffMs,
      signal: combined,
    })
    return { disk, close }
  } catch (error) {
    throw await afterClose(error, close)
  }
}

export async function openWorkspaceDisk(
  id: WorkspaceId,
  options: OpenWorkspaceDiskOptions,
): Promise<OpenedWorkspaceDisk> {
  const host = options.host ?? runtimeOpfsIoHost
  const source = options.source ?? {}
  let releaseLock: (() => void) | undefined
  if (!options.heldLock) {
    releaseLock = await acquireWorkspaceLock(
      id,
      options.wait ? WorkspaceBusy.WAIT : WorkspaceBusy.ERROR,
      options.signal,
    )
  }
  let raw: RawOpfsLease | undefined
  let driver: DiskfsDriver | undefined
  try {
    if (options.beforeOpen) {
      await raceAbort(options.beforeOpen(), options.signal, "Workspace open cancelled")
    }
    raw = await openRawOpfsDisk(id, {
      create: options.create,
      readOnly: options.readOnly,
      ...(options.signal ? { signal: options.signal } : {}),
      host,
      source,
    })
    const openDriver = DiskfsDriver.open(raw.disk, {
      volumeId: diskVolumeId(id),
      readOnly: options.readOnly,
      formatIfEmpty: options.create,
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    })
    driver = await raceAbort(openDriver, options.signal, "Workspace open cancelled")
    raw.disk.endStartup()
  } catch (error) {
    if (driver) await driver.release().catch(() => {})
    const failure = await afterClose(error, raw?.close)
    // A no-op once a stop that could not be proven stranded the workspace's lock.
    releaseLock?.()
    throw failure
  }
  const activeDriver = driver
  const activeRaw = raw
  let closed = false
  return {
    driver: activeDriver,
    async close() {
      if (closed) return
      closed = true
      const failures: unknown[] = []
      const fail = (error: unknown) => void failures.push(error)
      await activeDriver.release().catch(fail)
      await activeRaw.close().catch(fail)
      // A no-op once a stop that could not be proven stranded the workspace's lock.
      releaseLock?.()
      throwFailures(failures, "Workspace close failed")
    },
  }
}

async function readMetaSlots(disk: OpfsExtentDisk): Promise<readonly [Uint8Array, Uint8Array]> {
  if (disk.initialMetaSlots) return disk.initialMetaSlots
  const slot0 = new Uint8Array(BLOCK_SIZE)
  const slot1 = new Uint8Array(BLOCK_SIZE)
  await disk.readMeta(0, slot0)
  await disk.readMeta(1, slot1)
  return [slot0, slot1]
}

function checkRemovalSuperblockFormat(
  slot0: Uint8Array,
  slot1: Uint8Array,
  allowUnformatted: boolean,
): void {
  if (isAllZeroBytes(slot0) && isAllZeroBytes(slot1)) {
    if (allowUnformatted) return
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Workspace metadata superblocks are empty")
  }
  try {
    const selection = selectSuperblock(slot0, slot1)
    if (selection.unsupported) {
      throw new UnsupportedFormatError(selection.unsupported)
    }
  } catch (error) {
    if (error instanceof UnsupportedFormatError) throw error
    if (error instanceof CorruptDiskError && error.code === VfsErrorCode.UnsupportedFormat) {
      throw new UnsupportedFormatError(error.message)
    }
    if (error instanceof CorruptDiskError && allowUnformatted) return
    throw error
  }
}

/**
 * Acquire exclusive physical `meta` SyncAccessHandle (`create: false`) under the caller's held
 * `workspace` Web Lock, verify v1 format via `selectSuperblock` (refusing `UNSUPPORTED_FORMAT`
 * without modifying anything, and failing closed on zero/torn `meta` unless `allowUnformatted`
 * is set for an unissued `draft`), and keep `meta` held until the returned callback runs. A volume
 * whose directory does not exist answers undefined.
 */
export async function authorizeWorkspaceMeta(
  id: WorkspaceId,
  options: {
    readonly allowUnformatted: boolean
    readonly signal?: AbortSignal
    readonly host?: OpfsIoHost
    readonly source?: OpfsSource
  },
): Promise<(() => Promise<void>) | undefined> {
  let raw: RawOpfsLease
  try {
    raw = await openRawOpfsDisk(id, {
      create: false,
      readOnly: true,
      metaOnly: true,
      ...(options.signal ? { signal: options.signal } : {}),
      host: options.host ?? runtimeOpfsIoHost,
      source: options.source ?? {},
    })
  } catch (error) {
    if (isMissing(error) && !(await hasVolumeDirectory(id))) return undefined
    if (options.allowUnformatted && (isMissing(error) || isCorrupt(error))) {
      return async () => {}
    }
    throw error
  }
  try {
    const [slot0, slot1] = await readMetaSlots(raw.disk)
    checkRemovalSuperblockFormat(slot0, slot1, options.allowUnformatted)
    return () => raw.close()
  } catch (error) {
    throw await afterClose(error, raw.close)
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof VfsErrnoError && error.errno === Errno.ENOENT
}

function isCorrupt(error: unknown): boolean {
  return error instanceof CorruptDiskError && error.code === VfsErrorCode.CorruptDisk
}

/**
 * Erase the named root `id` if its mount fails `CORRUPT_DISK`, while the caller holds its exclusive
 * workspace lock. The volume is first opened the way a boot opens it, crash recovery included, so a
 * volume that opens fails `EINVAL`, a newer build's volume fails `UNSUPPORTED_FORMAT`, and any other
 * failure, a failed read among them, propagates, each leaving the volume in place. Only
 * `CorruptDiskError("CORRUPT_DISK")`, raised from what was read, erases. A volume that does not
 * exist is already erased.
 *
 * In Chromium, pages from after a clear of the site's data do not see this page's lock and may have
 * made a healthy volume `id`, even at the same path. So the root is noted before the open, and once
 * the site has another one the deletion fails with `VfsOwnerLostError`: the page needs a reload.
 */
export async function eraseCorruptVolume(
  id: WorkspaceId,
  options: { readonly host?: OpfsIoHost; readonly source?: OpfsSource },
): Promise<void> {
  const noted = await requireOpfsRoot(STORAGE_UNAVAILABLE)
  let opened: OpenedWorkspaceDisk
  try {
    opened = await openWorkspaceDisk(id, {
      create: false,
      readOnly: false,
      wait: false,
      heldLock: true,
      ...options,
    })
  } catch (error) {
    if (isMissing(error)) return
    if (!isCorrupt(error)) throw publicFormatError(error)
    const { handoffMs } = options.host ?? runtimeOpfsIoHost
    await removeOpfsVolumeDirectory(id, handoffMs, admitOnly(noted))
    return
  }
  await opened.close()
  throw new VfsErrnoError(Errno.EINVAL, `Workspace ${id} opens, so it is not corrupt`)
}

function publicFormatError(error: unknown): unknown {
  if (error instanceof CorruptDiskError && error.code === VfsErrorCode.UnsupportedFormat) {
    return new UnsupportedFormatError(error.message)
  }
  return error
}

const STORAGE_UNAVAILABLE = "OPFS workspace storage is unavailable"

/** The directory holding every volume and its path, looked up now from a fresh OPFS root. */
async function currentDisks(admit?: RootAdmission): Promise<{
  readonly path: string
  readonly dir: FileSystemDirectoryHandle
}> {
  const root = await findStorageRoot(STORAGE_UNAVAILABLE, admit)
  if (!root) throw new DOMException("The site has no Waffle storage", "NotFoundError")
  return { path: root.disks, dir: await root.openDisks(false) }
}

async function hasVolumeDirectory(id: WorkspaceId): Promise<boolean> {
  try {
    const { dir } = await currentDisks()
    await settled(dir.getDirectoryHandle(id))
    return true
  } catch (error) {
    if (domErrorName(error) === "NotFoundError") return false
    throw error
  }
}

/**
 * Idempotently delete the volume directory of `id` (`NotFoundError` = ok). A handle still open
 * below it refuses the removal with `NoModificationAllowedError`: the removal waits it out for
 * `handoffMs`, as an open does, then fails `STORAGE_HANDOFF_TIMEOUT`. `admit` checks the OPFS root
 * before every attempt.
 */
export async function removeOpfsVolumeDirectory(
  id: WorkspaceId,
  handoffMs: number,
  admit?: RootAdmission,
): Promise<void> {
  assertNotStranded(id)
  try {
    let disks = await currentDisks(admit)
    const remove = () =>
      disks.dir.removeEntry(id, { recursive: true }).then(
        () => ({ value: undefined }),
        (error: unknown) => ({ error }),
      )
    await retryHandoff(remove, {
      deadline: performance.now() + handoffMs,
      retry: (error) => {
        if (domErrorName(error) !== "NoModificationAllowedError") throw error
      },
      expired: (error) => {
        const path = `${disks.path}/${id}`
        return new VfsError(
          VfsErrorCode.StorageHandoffTimeout,
          OPFS_VFS,
          `OPFS directory ${path} is still held by another handle after the handoff budget`,
          { detail: storageErrorDetail(error, path) },
        )
      },
      // Never retry through a handle Clear site data may have outdated. Cleared storage has no
      // such directory, which ends the removal as NotFoundError.
      beforeRetry: async () => {
        disks = await currentDisks(admit)
      },
    })
  } catch (error) {
    if (domErrorName(error) === "NotFoundError") return
    throw error
  }
}
