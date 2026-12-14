import { FaultingMemoryDisk } from "../../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../../vfs/diskfs/engine.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import {
  createWorkspacesApi,
  type WorkspaceCatalogStore,
  type WorkspaceInfo,
  type WorkspacesApi,
} from "../../workspaces.js"
import type {
  AcquiredVolumeLease,
  DraftWorkspaceSession,
  VolumeLeaseProvider,
} from "../../vfs/public/workspaces.js"

/** Counters observed on every diskfs driver the workspace leases hand out. */
interface DriverProbe {
  acquires: number
  readPages: number
  captured: number
  released: number
  /** Runs inside every page read, while the exporter's pull is in flight. */
  onReadPages?: () => void
}

/** Steps a test can hold open; each runs inside the step it names and may await a gate. */
export interface MemoryWorkspaceGates {
  /** Inside the catalog read, before it returns the record. */
  readonly getRecord?: () => Promise<void>
  /** After the lease is taken, before `acquire()` returns it. */
  readonly acquired?: () => Promise<void>
  /** When a lease release starts, before it releases anything; a rejection fails the release. */
  readonly releasing?: () => Promise<void>
  /** After a lease is released. */
  readonly released?: (volumeId: string) => void
}

export interface MemoryWorkspaces {
  readonly workspaces: WorkspacesApi
  readonly leased: ReadonlySet<string>
  readonly drafts: ReadonlyMap<string, WorkspaceInfo>
  readonly probe: DriverProbe
}

function workspaceInfo(id: string, name: string, metadata = {}): WorkspaceInfo {
  return {
    id,
    name,
    backend: "opfs",
    format: "waffle-diskfs-v1",
    retention: "persistent",
    metadata,
    metadataVersion: 1,
  }
}

function instrument(driver: DiskfsDriver, probe: DriverProbe): void {
  const readPages = driver.readPages.bind(driver)
  const capture = driver.captureRevision.bind(driver)
  const release = driver.releaseRevision.bind(driver)
  driver.readPages = (revision, start, count) => {
    probe.readPages++
    probe.onReadPages?.()
    return readPages(revision, start, count)
  }
  driver.captureRevision = (context, inode) => {
    probe.captured++
    return capture(context, inode)
  }
  driver.releaseRevision = (revision) => {
    probe.released++
    release(revision)
  }
}

/**
 * Standalone workspaces API over in-memory diskfs volumes. A lease is exclusive per volume, and
 * releasing it keeps only the durable image, as reopening an OPFS workspace would.
 */
export function memoryWorkspaces(gates: MemoryWorkspaceGates = {}): MemoryWorkspaces {
  const disks = new Map<string, FaultingMemoryDisk>()
  const leased = new Set<string>()
  const published = new Map<string, WorkspaceInfo>()
  const drafts = new Map<string, WorkspaceInfo>()
  const probe: DriverProbe = { acquires: 0, readPages: 0, captured: 0, released: 0 }
  let sequence = 1
  const nextId = (): string => `00000000-0000-4000-8000-${String(sequence++).padStart(12, "0")}`

  const catalog: WorkspaceCatalogStore = {
    async createRecord(name, metadata) {
      const info = workspaceInfo(nextId(), name, metadata)
      const disk = new FaultingMemoryDisk()
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: info.id })
      await driver.release()
      disks.set(info.id, disk.cloneAfterCrash())
      published.set(info.id, info)
      return info
    },
    async createDraftSession(name): Promise<DraftWorkspaceSession> {
      const info = workspaceInfo(nextId(), name)
      const disk = new FaultingMemoryDisk()
      disks.set(info.id, disk)
      drafts.set(info.id, info)
      const driver = await DiskfsDriver.open(disk, {
        formatIfEmpty: true,
        readOnly: false,
        volumeId: info.id,
      })
      instrument(driver, probe)
      let closed = false
      const closeDisk = async (): Promise<void> => {
        if (closed) return
        closed = true
        disks.set(info.id, disk.cloneAfterCrash())
        await driver.release()
      }
      return {
        info,
        lease: {
          volumeId: info.id,
          driver,
          async syncBeforeRelease() {
            const receipt = await driver.sync(0n)
            return receipt.kind === "durable" ? receipt.commit : 0n
          },
          releaseLease: closeDisk,
        },
        async publish() {
          await closeDisk()
          drafts.delete(info.id)
          published.set(info.id, info)
          return info
        },
        async abort() {
          await closeDisk().catch(() => undefined)
          drafts.delete(info.id)
          disks.delete(info.id)
        },
      }
    },
    // No removal backend, so no removal can stop halfway.
    async listRecords() {
      return { records: Array.from(published.values()), pendingRemovals: [] }
    },
    async getRecord(id) {
      await gates.getRecord?.()
      return published.get(id)
    },
    async updateRecord(id, change) {
      const info = published.get(id)
      if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
      const next = change(info)
      published.set(id, next)
      return next
    },
  }

  const openLease = async (
    volumeId: string,
    disk: FaultingMemoryDisk,
    readOnly: boolean,
  ): Promise<AcquiredVolumeLease> => {
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, readOnly, volumeId })
    instrument(driver, probe)
    return {
      volumeId,
      driver,
      async syncBeforeRelease() {
        const result = await driver.sync(0n)
        return result.kind === "durable" ? result.commit : 0n
      },
      async releaseLease() {
        await gates.releasing?.()
        try {
          disks.set(volumeId, disk.cloneAfterCrash())
          await driver.release()
        } finally {
          leased.delete(volumeId)
          gates.released?.(volumeId)
        }
      },
    }
  }

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(volumeId, options) {
      probe.acquires++
      if (leased.has(volumeId)) throw new VfsErrnoError(Errno.EBUSY, `${volumeId} is leased`)
      const disk = disks.get(volumeId)
      if (!disk) throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${volumeId}`)
      leased.add(volumeId)
      let lease: AcquiredVolumeLease
      try {
        lease = await openLease(volumeId, disk, options.readOnly)
      } catch (error) {
        leased.delete(volumeId)
        throw error
      }
      await gates.acquired?.()
      return lease
    },
  }

  return { workspaces: createWorkspacesApi({ catalog, leaseProvider }), leased, drafts, probe }
}
