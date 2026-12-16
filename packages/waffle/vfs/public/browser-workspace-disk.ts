import { DiskfsDriver } from "../diskfs/engine.js"
import { CorruptDiskError, isAllZeroBytes, selectSuperblock } from "../diskfs/format.js"
import { OpfsExtentDisk, pageOpfsControl } from "../diskfs/opfs-disk.js"
import { runtimeOpfsIoHost, type OpfsIoHost, type OpfsSource } from "../diskfs/opfs-io-host.js"
import { DISKFS_OPFS_ROOT } from "../diskfs/opfs-layout.js"
import { abortError, raceAbort } from "../diskfs/opfs-probe.js"
import { requireOpfsRoot } from "../diskfs/storage-availability.js"
import { acquireWorkspaceLock, diskVolumeId, WorkspaceBusy } from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { StorageUnavailableError, UnsupportedFormatError } from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"
import { BLOCK_SIZE, DEFAULT_GUEST_GID, DEFAULT_GUEST_UID } from "../types.js"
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
  /** Release the driver, close OPFS handles, retire the I/O worker, and release any lock taken here. */
  close(): Promise<void>
}

interface RawOpfsLease {
  readonly disk: OpfsExtentDisk
  close(): Promise<void>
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
  const owner = options.host.owner(options.source)
  const lease = options.metaOnly ? await owner.openMetadataOnly() : await owner.open()
  const lost = new AbortController()
  const combined = options.signal ? AbortSignal.any([options.signal, lost.signal]) : lost.signal
  let disk: OpfsExtentDisk | undefined
  let retiring = false
  const onLost = (unavailable: boolean): void => {
    const error = unavailable
      ? new StorageUnavailableError("OPFS storage or Web Locks permission was denied")
      : new VfsErrnoError(Errno.EIO, "OPFS I/O worker failed")
    lost.abort(error)
    disk?.fail(error)
    if (retiring || disk?.closing) return
  }
  const control = pageOpfsControl(lease.opfsControl, onLost)
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    retiring = true
    let confirmed = false
    try {
      await disk?.close()
      confirmed = disk?.handlesClosed === true
    } finally {
      lease.opfsPort.close()
      await control.retire(confirmed)
      await owner.stop(false)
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
    await close().catch(() => {})
    throw error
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
    await raw?.close().catch(() => {})
    releaseLock?.()
    throw error
  }
  const activeDriver = driver
  const activeRaw = raw
  let closed = false
  return {
    driver: activeDriver,
    async close() {
      if (closed) return
      closed = true
      try {
        await activeDriver.release()
      } finally {
        try {
          await activeRaw.close()
        } finally {
          releaseLock?.()
        }
      }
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
 * is set for an unissued `draft`), and keep `meta` held until the returned callback runs.
 */
export async function authorizeWorkspaceMeta(
  id: WorkspaceId,
  options: {
    readonly allowUnformatted: boolean
    readonly host?: OpfsIoHost
    readonly source?: OpfsSource
  },
): Promise<() => Promise<void>> {
  let raw: RawOpfsLease
  try {
    raw = await openRawOpfsDisk(id, {
      create: false,
      readOnly: true,
      metaOnly: true,
      host: options.host ?? runtimeOpfsIoHost,
      source: options.source ?? {},
    })
  } catch (error) {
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
    await raw.close().catch(() => {})
    throw error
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
 */
export async function eraseCorruptVolume(
  id: WorkspaceId,
  options: { readonly host?: OpfsIoHost; readonly source?: OpfsSource },
): Promise<void> {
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
    await removeOpfsVolumeDirectory(id)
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

/** Idempotently delete `<OPFS root>/waffle-disks/<id>` (`NotFoundError` = ok). */
export async function removeOpfsVolumeDirectory(id: WorkspaceId): Promise<void> {
  const root = await requireOpfsRoot("OPFS workspace storage is unavailable")
  let disksDir: FileSystemDirectoryHandle
  try {
    disksDir = await root.getDirectoryHandle(DISKFS_OPFS_ROOT, { create: false })
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return
    throw error
  }
  try {
    await disksDir.removeEntry(id, { recursive: true })
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return
    throw error
  }
}
