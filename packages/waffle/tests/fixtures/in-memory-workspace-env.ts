import { FaultingMemoryDisk } from "../../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../../vfs/diskfs/engine.js"
import type { CatalogRow } from "../../vfs/diskfs/workspace-catalog.js"
import { Errno, VfsErrnoError } from "../../vfs/errno.js"
import {
  createWorkspaceRemover,
  type DurableCatalogEntry,
  type WorkspaceRemovalOps,
} from "../../vfs/ownership/removal.js"
import type { CoordinationChannel, CoordinationMessage } from "../../vfs/ownership/index.js"
import type {
  AcquiredVolumeLease,
  DraftWorkspaceSession,
  VolumeLeaseProvider,
  WorkspaceRemover,
  WorkspaceTakeoverDeps,
} from "../../vfs/public/workspaces.js"
import type {
  WorkspaceCatalogListing,
  WorkspaceCatalogStore,
  WorkspaceInfo,
  WorkspaceMetadata,
} from "../../workspaces.js"

interface SlotRecord {
  row: CatalogRow
  bothDeleted: boolean
}

export function makeInMemoryWorkspaceEnv() {
  const disks = new Map<string, FaultingMemoryDisk>()
  const leased = new Set<string>()
  const rows = new Map<string, SlotRecord>()
  let seq = 1

  const makeUuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

  const makeInfo = (id: string, name: string, metadata: WorkspaceMetadata = {}): WorkspaceInfo => ({
    id,
    name,
    backend: "opfs",
    format: "waffle-diskfs-v1",
    retention: "persistent",
    metadata,
    metadataVersion: 1,
  })

  const publishedView = (): Map<string, WorkspaceInfo> => {
    const out = new Map<string, WorkspaceInfo>()
    for (const [id, entry] of rows) {
      if (entry.row.state === "active") out.set(id, entry.row.info)
    }
    return out
  }

  const draftsView = (): Map<string, WorkspaceInfo> => {
    const out = new Map<string, WorkspaceInfo>()
    for (const [id, entry] of rows) {
      if (entry.row.state === "draft") out.set(id, entry.row.info)
    }
    return out
  }

  const catalog: WorkspaceCatalogStore = {
    async createRecord(name: string, metadata: WorkspaceMetadata = {}): Promise<WorkspaceInfo> {
      const id = makeUuid(seq++)
      const info = makeInfo(id, name, metadata)
      const disk = new FaultingMemoryDisk()
      const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, volumeId: id })
      await driver.release()
      disks.set(id, disk.cloneAfterCrash())
      rows.set(id, { row: { state: "active", info }, bothDeleted: false })
      return info
    },
    async createDraftSession(name: string): Promise<DraftWorkspaceSession> {
      const id = makeUuid(seq++)
      const info = makeInfo(id, name)
      const disk = new FaultingMemoryDisk()
      disks.set(id, disk)
      rows.set(id, { row: { state: "draft", info }, bothDeleted: false })
      leased.add(id)
      let driver: DiskfsDriver
      try {
        driver = await DiskfsDriver.open(disk, {
          formatIfEmpty: true,
          readOnly: false,
          volumeId: id,
        })
      } catch (err) {
        leased.delete(id)
        rows.delete(id)
        disks.delete(id)
        throw err
      }
      let closed = false
      const closeDisk = async (): Promise<void> => {
        if (closed) return
        closed = true
        disks.set(id, disk.cloneAfterCrash())
        await driver.release()
      }
      return {
        info,
        lease: {
          volumeId: id,
          driver,
          async syncBeforeRelease(): Promise<bigint> {
            const r = await driver.sync(0n)
            return r.kind === "durable" ? r.commit : 0n
          },
          releaseLease: closeDisk,
        },
        async publish(): Promise<WorkspaceInfo> {
          try {
            await closeDisk()
            rows.set(id, { row: { state: "active", info }, bothDeleted: false })
            return info
          } finally {
            leased.delete(id)
          }
        },
        async abort(): Promise<void> {
          try {
            await closeDisk().catch(() => undefined)
            if (rows.get(id)?.row.state === "draft") {
              rows.delete(id)
              disks.delete(id)
            }
          } finally {
            leased.delete(id)
          }
        },
      }
    },
    async listRecords(): Promise<WorkspaceCatalogListing> {
      const records: WorkspaceInfo[] = []
      const pendingRemovals: string[] = []
      const pendingDrafts: string[] = []
      for (const [id, entry] of rows) {
        if (entry.row.state === "active") records.push(entry.row.info)
        else if (entry.row.state === "draft") pendingDrafts.push(id)
        else if (entry.row.state === "deleting" || !entry.bothDeleted) pendingRemovals.push(id)
      }
      return { records, pendingRemovals, pendingDrafts }
    },
    async getRecord(id: string): Promise<WorkspaceInfo | undefined> {
      const entry = rows.get(id)
      return entry?.row.state === "active" ? entry.row.info : undefined
    },
    async updateRecord(id, change): Promise<WorkspaceInfo> {
      const entry = rows.get(id)
      if (!entry || entry.row.state !== "active") {
        throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
      }
      const next = change(entry.row.info)
      rows.set(id, { row: { state: "active", info: next }, bothDeleted: false })
      return next
    },
  }

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(volumeId, opts): Promise<AcquiredVolumeLease> {
      if (leased.has(volumeId)) {
        throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} is leased`)
      }
      const disk = disks.get(volumeId)
      if (!disk) throw new VfsErrnoError(Errno.ENOENT, `Unknown volume ${volumeId}`)
      leased.add(volumeId)
      try {
        const driver = await DiskfsDriver.open(disk, {
          formatIfEmpty: true,
          readOnly: opts.readOnly,
          volumeId,
        })
        return {
          volumeId,
          driver,
          async syncBeforeRelease(): Promise<bigint> {
            const r = await driver.sync(0n)
            return r.kind === "durable" ? r.commit : 0n
          },
          async releaseLease(): Promise<void> {
            try {
              disks.set(volumeId, disk.cloneAfterCrash())
              await driver.release()
            } finally {
              leased.delete(volumeId)
            }
          },
        }
      } catch (err) {
        leased.delete(volumeId)
        throw err
      }
    },
  }

  const removalOps: WorkspaceRemovalOps = {
    async lockExclusive(id, onLocked) {
      if (leased.has(id)) throw new VfsErrnoError(Errno.EBUSY, "Busy")
      leased.add(id)
      onLocked?.()
      return async () => {
        leased.delete(id)
      }
    },
    async readDurableEntry(id): Promise<DurableCatalogEntry | undefined> {
      const entry = rows.get(id)
      if (!entry) return undefined
      return { row: entry.row, bothSlotsDeleted: entry.bothDeleted }
    },
    async authorizePhysicalMeta() {
      return async () => {}
    },
    async writeDeleting(id, authorized) {
      const entry = rows.get(id)
      if (!entry) return
      rows.set(id, {
        row: {
          state: "deleting",
          authorized,
          info: { ...entry.row.info, metadata: {} },
        },
        bothDeleted: false,
      })
    },
    async writeDeleted(id) {
      const entry = rows.get(id)
      if (!entry) return
      const alreadyDeleted = entry.row.state === "deleted"
      rows.set(id, {
        row: {
          state: "deleted",
          info: { ...entry.row.info, metadata: {} },
        },
        bothDeleted: alreadyDeleted,
      })
    },
    async deleteDraftRow(id) {
      if (rows.get(id)?.row.state === "draft") rows.delete(id)
    },
    async removeVolumeDirectory(id) {
      disks.delete(id)
    },
  }

  const listeners = new Set<(msg: CoordinationMessage) => void>()
  const coordinationChannel: CoordinationChannel = {
    postMessage(msg) {
      for (const l of listeners) queueMicrotask(() => l(msg))
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    close() {
      listeners.clear()
    },
  }

  const takeover: WorkspaceTakeoverDeps = {
    channel: coordinationChannel,
    async probeFree(volumeId) {
      if (leased.has(volumeId)) throw new VfsErrnoError(Errno.EBUSY, `Volume ${volumeId} is leased`)
    },
  }

  const remover: WorkspaceRemover = createWorkspaceRemover(removalOps)

  return {
    catalog,
    leaseProvider,
    removalOps,
    remover,
    coordinationChannel,
    takeover,
    disks,
    leased,
    rows,
    get published() {
      return publishedView()
    },
    get drafts() {
      return draftsView()
    },
  }
}

export async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export function source(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}
