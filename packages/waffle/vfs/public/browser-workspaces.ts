import { runtimeOpfsIoHost, type OpfsIoHost, type OpfsSource } from "../diskfs/opfs-io-host.js"
import { admitOnly } from "../diskfs/lock-root.js"
import { raceAbort } from "../diskfs/opfs-probe.js"
import {
  classifyWebLockError,
  requireOpfsRoot,
  requireWebLocks,
} from "../diskfs/storage-availability.js"
import {
  CatalogRowState,
  OpfsWorkspaceCatalog,
  isIncompletePublication,
  isRowDeletedInBothSlots,
  isRowPendingRemoval,
  isVisibleRow,
  readCatalogEntry,
  readOpfsCatalogSlots,
  rowInfo,
  withOriginCatalogLock,
  type OpfsCatalogStorage,
} from "../diskfs/workspace-catalog.js"
import {
  assertNotStranded,
  diskVolumeId,
  heldWorkspaceLocks,
  workspaceLockName,
  workspaceLockReleasable,
} from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  cleanupDraftLocked,
  createWorkspaceRemover,
  type DurableCatalogEntry,
  type WorkspaceRemovalOps,
} from "../ownership/removal.js"
import { StorageBackend, type FilesystemDriver } from "../types.js"
import type { OpenedWorkspaceDisk } from "./browser-workspace-disk.js"
import type { WorkspaceId, WorkspaceInfo, WorkspaceMetadata, WorkspacesApi } from "./types.js"
import {
  createWorkspacesApi,
  abortedBy,
  cleanedUp,
  type DraftWorkspaceSession,
  type VolumeLeaseProvider,
  type WorkspaceCatalogStore,
} from "./workspaces.js"

/** Internal typed seams for deterministic OPFS workspace & catalog tests. */
export interface OpfsWorkspacesTestOptions {
  readonly opfsHost?: OpfsIoHost
  readonly opfsSource?: OpfsSource
  readonly catalogStorage?: OpfsCatalogStorage
  readonly onDraftStage?: (
    stage: "after-draft-row" | "after-format" | "between-publish-slots",
    id: WorkspaceId,
  ) => Promise<void> | void
}

async function retention(): Promise<WorkspaceInfo["retention"]> {
  const persisted = await globalThis.navigator?.storage?.persisted?.().catch(() => undefined)
  if (persisted === undefined) return "unknown"
  return persisted ? "persistent" : "best-effort"
}

/**
 * Take the workspace's exclusive Web Lock, failing EBUSY at once unless `wait`, and EIO at once
 * for a workspace this page stranded, whose lock it still holds and never lets go.
 * Missing or denied Web Locks fails closed with `StorageUnavailableError`.
 */
function lockWorkspace(
  id: WorkspaceId,
  options: { readonly wait: boolean; readonly onLocked?: () => void },
): Promise<() => Promise<void>> {
  let locks: LockManager
  try {
    assertNotStranded(id)
    locks = requireWebLocks("Web Locks API is unavailable for workspace ownership")
  } catch (error) {
    return Promise.reject(error as Error)
  }
  const acquired = Promise.withResolvers<() => Promise<void>>()
  const released = Promise.withResolvers<void>()
  const done = locks.request(
    workspaceLockName(id),
    { mode: "exclusive", ifAvailable: !options.wait },
    (lock) => {
      if (!lock) {
        acquired.reject(new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is open`))
        return
      }
      options.onLocked?.()
      acquired.resolve(async () => {
        // An I/O Worker that may still hold the workspace's handles keeps the lock held.
        if (!workspaceLockReleasable(id)) return
        released.resolve()
        await done
      })
      return released.promise
    },
  )
  void done.catch((error: unknown) => {
    const unavailable = classifyWebLockError(error, "Workspace Web Lock is unavailable")
    acquired.reject(unavailable ?? error)
  })
  return acquired.promise
}

function createRemovalOps(
  catalog: OpfsWorkspaceCatalog,
  host: OpfsIoHost,
  source: OpfsSource,
): WorkspaceRemovalOps {
  return {
    lockExclusive: (id, onLocked) =>
      lockWorkspace(id, { wait: false, ...(onLocked ? { onLocked } : {}) }),
    async readDurableEntry(id, signal): Promise<DurableCatalogEntry | undefined> {
      const snapshot = await catalog.readDurableSnapshot(signal)
      const row = snapshot.rows.get(id)
      if (!row) return undefined
      return { row, bothSlotsDeleted: isRowDeletedInBothSlots(id, snapshot) }
    },
    async authorizePhysicalMeta(id, options) {
      const { authorizeWorkspaceMeta } = await import("./browser-workspace-disk.js")
      return authorizeWorkspaceMeta(id, { ...options, host, source })
    },
    async writeDeleting(id, authorized, signal) {
      await catalog.transact((rows) => {
        const existing = rows.get(id)
        if (!existing) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
        const stripped: WorkspaceInfo = { ...rowInfo(existing), metadata: {} }
        return {
          kind: "set",
          id,
          row: { state: CatalogRowState.DELETING, authorized, info: stripped },
          result: undefined,
        }
      }, signal)
    },
    async writeDeleted(id) {
      await catalog.transact((rows) => {
        const existing = rows.get(id)
        if (!existing) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
        const stripped: WorkspaceInfo = { ...rowInfo(existing), metadata: {} }
        return {
          kind: "set",
          id,
          row: { state: CatalogRowState.DELETED, info: stripped },
          result: undefined,
        }
      })
    },
    async deleteDraftRow(id) {
      await catalog.transact((rows) => {
        const existing = rows.get(id)
        if (!existing || existing.state !== CatalogRowState.DRAFT) {
          return { kind: "noop", result: undefined }
        }
        return { kind: "delete", id, result: undefined }
      })
    },
    async removeVolumeDirectory(id) {
      const { removeOpfsVolumeDirectory } = await import("./browser-workspace-disk.js")
      await removeOpfsVolumeDirectory(id, host.handoffMs)
    },
  }
}

function createCatalogStore(
  catalog: OpfsWorkspaceCatalog,
  removalOps: WorkspaceRemovalOps,
  host: OpfsIoHost,
  source: OpfsSource,
  onDraftStage?: OpfsWorkspacesTestOptions["onDraftStage"],
): WorkspaceCatalogStore {
  const newWorkspaceInfo = async (
    workspaceName: string,
    metadata: WorkspaceMetadata,
  ): Promise<WorkspaceInfo> => ({
    id: crypto.randomUUID(),
    name: workspaceName,
    backend: StorageBackend.OPFS,
    format: "waffle-diskfs-v1",
    retention: await retention(),
    metadata,
    metadataVersion: 1,
  })

  const insertDraftRow = (info: WorkspaceInfo, signal?: AbortSignal): Promise<void> =>
    catalog.transact((rows) => {
      if (rows.has(info.id)) {
        throw new VfsErrnoError(Errno.EEXIST, `Workspace ${info.id} already exists`)
      }
      return {
        kind: "set",
        id: info.id,
        row: { state: CatalogRowState.DRAFT, info },
        result: undefined,
      }
    }, signal)

  /** `signal` can end only the wait for the first write: a row written `active` is published. */
  const publishDraftRow = async (info: WorkspaceInfo, signal?: AbortSignal): Promise<void> => {
    await catalog.transact((rows) => {
      const existing = rows.get(info.id)
      if (!existing || existing.state !== CatalogRowState.DRAFT) {
        throw new VfsErrnoError(Errno.ENOENT, `Workspace draft ${info.id} is no longer valid`)
      }
      return {
        kind: "set",
        id: info.id,
        row: { state: CatalogRowState.ACTIVE, info },
        result: undefined,
      }
    }, signal)
    await onDraftStage?.("between-publish-slots", info.id)
    // Write `active` to the second slot too so BOTH slots durably agree before acknowledging
    // `create()` or `import()` or exposing the volume for writes.
    await catalog.transact((rows) => {
      const existing = rows.get(info.id)
      if (!existing || existing.state !== CatalogRowState.ACTIVE) {
        throw new VfsErrnoError(Errno.ENOENT, `Workspace ${info.id} is no longer active`)
      }
      return {
        kind: "set",
        id: info.id,
        row: { state: CatalogRowState.ACTIVE, info: existing.info },
        result: undefined,
      }
    })
  }

  const tryCompletePublication = async (id: WorkspaceId): Promise<WorkspaceInfo | undefined> => {
    // This page holds a stranded workspace's lock for good: its row waits, as a busy one's does.
    if (!workspaceLockReleasable(id)) return undefined
    let releaseLock: (() => Promise<void>) | undefined
    try {
      releaseLock = await lockWorkspace(id, { wait: false })
    } catch (error) {
      if (error instanceof VfsErrnoError && error.errno === Errno.EBUSY) return undefined
      throw error
    }
    try {
      return await catalog.ensureDurablePublication(id)
    } catch (error) {
      if (error instanceof VfsErrnoError) return undefined
      throw error
    } finally {
      await releaseLock()
    }
  }

  const ensurePublishedForMutation = async (id: WorkspaceId): Promise<void> => {
    const snapshot = await catalog.readSnapshot()
    if (!isIncompletePublication(id, snapshot)) return
    const releaseLock = await lockWorkspace(id, { wait: false })
    try {
      await catalog.ensureDurablePublication(id)
    } finally {
      await releaseLock()
    }
  }

  return {
    async createRecord(workspaceName, metadata) {
      const info = await newWorkspaceInfo(workspaceName, metadata)
      // Acquire exclusive workspace Web Lock BEFORE inserting the draft row and hold it
      // continuously through formatting and publication (or into locked cleanupDraft on failure).
      const releaseLock = await lockWorkspace(info.id, { wait: false })
      let opened: { close(): Promise<void> } | undefined
      try {
        await insertDraftRow(info)
        await onDraftStage?.("after-draft-row", info.id)
        const { openWorkspaceDisk } = await import("./browser-workspace-disk.js")
        opened = await openWorkspaceDisk(info.id, {
          create: true,
          readOnly: false,
          wait: false,
          heldLock: true,
          host,
          source,
        })
        await opened.close()
        opened = undefined
        await onDraftStage?.("after-format", info.id)
        await publishDraftRow(info)
        return info
      } catch (error) {
        if (opened) await opened.close().catch(() => undefined)
        await cleanupDraftLocked(info.id, removalOps).catch(() => undefined)
        throw error
      } finally {
        await releaseLock()
      }
    },

    async createDraftSession(workspaceName, { signal } = {}): Promise<DraftWorkspaceSession> {
      const info = await newWorkspaceInfo(workspaceName, {})
      const releaseLock = await lockWorkspace(info.id, { wait: false })
      let inserted = false
      let opening: Promise<OpenedWorkspaceDisk> | undefined
      let closing: Promise<void> | undefined
      let settled = false
      const releaseOnce = async (): Promise<void> => {
        if (settled) return
        settled = true
        await releaseLock()
      }
      /** Also waits for an open the abort left behind, so the volume's Worker is gone after it. */
      const closeDisk = async (): Promise<void> => {
        closing ??= opening?.then((disk) => disk.close())
        await closing
      }
      const discard = async (): Promise<void> => {
        await closeDisk().catch(() => undefined)
        await cleanupDraftLocked(info.id, removalOps).catch(() => undefined)
        await releaseOnce()
      }
      let driver: FilesystemDriver
      try {
        await insertDraftRow(info, signal)
        inserted = true
        await onDraftStage?.("after-draft-row", info.id)
        const { openWorkspaceDisk } = await import("./browser-workspace-disk.js")
        opening = openWorkspaceDisk(info.id, {
          create: true,
          readOnly: false,
          wait: false,
          heldLock: true,
          ...(signal ? { signal } : {}),
          host,
          source,
        })
        driver = (await raceAbort(opening, signal)).driver
        await onDraftStage?.("after-format", info.id)
      } catch (error) {
        // An insertion that the abort ended wrote nothing, so there is nothing to look for.
        const nothingWritten = !inserted && abortedBy(error, signal)
        await cleanedUp(nothingWritten ? releaseOnce() : discard(), signal)
        throw error
      }
      return {
        info,
        lease: {
          volumeId: diskVolumeId(info.id),
          driver,
          async syncBeforeRelease() {
            const receipt = await driver.sync(0n)
            return receipt.kind === "durable" ? receipt.commit : 0n
          },
          releaseLease: closeDisk,
        },
        async publish() {
          await raceAbort(closeDisk(), signal)
          await publishDraftRow(info, signal)
          await releaseOnce()
          return info
        },
        abort: discard,
      }
    },

    async updateRecord(id, change) {
      await ensurePublishedForMutation(id)
      return catalog.transact((rows) => {
        const existing = rows.get(id)
        if (!isVisibleRow(existing)) {
          throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
        }
        const next = change(rowInfo(existing))
        return {
          kind: "set",
          id,
          row: { state: CatalogRowState.ACTIVE, info: next },
          result: next,
        }
      })
    },

    async listRecords() {
      const snapshot = await catalog.readSnapshot()
      const records: WorkspaceInfo[] = []
      const pendingRemovals: WorkspaceId[] = []
      const pendingDrafts: WorkspaceId[] = []
      const incompletePublications: WorkspaceId[] = []
      const otherRows = snapshot.kind === "ready" ? snapshot.otherRows : undefined
      for (const [id, row] of snapshot.rows) {
        if (isVisibleRow(row)) {
          if (isIncompletePublication(id, snapshot)) incompletePublications.push(id)
          else records.push(rowInfo(row))
        } else if (row.state === CatalogRowState.DRAFT) {
          pendingDrafts.push(id)
        } else if (isRowPendingRemoval(id, row, otherRows)) {
          pendingRemovals.push(id)
        }
      }
      for (const id of incompletePublications) {
        const recovered = await tryCompletePublication(id)
        if (recovered) records.push(recovered)
      }
      return { records, pendingRemovals, pendingDrafts }
    },

    async getRecord(id) {
      const snapshot = await catalog.readSnapshot()
      const row = snapshot.rows.get(id)
      if (!isVisibleRow(row)) return undefined
      if (isIncompletePublication(id, snapshot)) return tryCompletePublication(id)
      return rowInfo(row)
    },

    async canOpenRecord(id, signal) {
      const snapshot = await catalog.readSnapshot(signal)
      return isVisibleRow(snapshot.rows.get(id))
    },

    async getPublishedRecordLocked(id, signal) {
      const snapshot = await catalog.readSnapshot(signal)
      const row = snapshot.rows.get(id)
      if (!isVisibleRow(row) || isIncompletePublication(id, snapshot)) return undefined
      return rowInfo(row)
    },
  }
}

export function createBrowserCatalogStorage(
  host: OpfsIoHost = runtimeOpfsIoHost,
  source: OpfsSource = {},
): OpfsCatalogStorage {
  return {
    readSlots: readOpfsCatalogSlots,
    retirePending: () => host.retirePendingCatalog(),
    withCatalogLock: withOriginCatalogLock,
    withWriter: (run, signal) => host.withCatalogWorker(run, source, signal && { signal }),
  }
}

/**
 * Browser-backed OPFS workspaces: a crash-atomic two-slot OPFS catalog, diskfs volumes on
 * `OpfsExtentDisk` borrowed from the page's single `OpfsIoHost` under the workspace's exclusive
 * Web Lock, and two-slot physically authorized deletion.
 */
export function createBrowserWorkspacesApi(): WorkspacesApi {
  return createOpfsWorkspacesApi()
}

export function createOpfsWorkspacesApi(options: OpfsWorkspacesTestOptions = {}): WorkspacesApi {
  const host = options.opfsHost ?? runtimeOpfsIoHost
  const source = options.opfsSource ?? {}
  const catalogStorage = options.catalogStorage ?? createBrowserCatalogStorage(host, source)
  const opfsCatalog = new OpfsWorkspaceCatalog(catalogStorage)
  const removalOps = createRemovalOps(opfsCatalog, host, source)
  const catalog = createCatalogStore(opfsCatalog, removalOps, host, source, options.onDraftStage)

  /** The workspaces this API object holds an exclusive lease on now. */
  const leased = new Set<WorkspaceId>()

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(id, { tryOnly, readOnly, signal }) {
      const { openWorkspaceDisk } = await import("./browser-workspace-disk.js")
      const opened = await openWorkspaceDisk(id, {
        create: false,
        readOnly,
        wait: !tryOnly,
        ...(signal ? { signal } : {}),
        beforeOpen: async () => {
          const snapshot = await opfsCatalog.readSnapshot(signal)
          const row = snapshot.rows.get(id)
          if (!isVisibleRow(row)) return
          if (!readOnly || isIncompletePublication(id, snapshot)) {
            const confirmed = await opfsCatalog.ensureDurablePublication(id, signal)
            if (!confirmed) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
          }
        },
        host,
        source,
      })
      leased.add(id)
      return {
        volumeId: diskVolumeId(id),
        driver: opened.driver,
        async syncBeforeRelease() {
          const receipt = await opened.driver.sync(0n)
          return receipt.kind === "durable" ? receipt.commit : 0n
        },
        releaseLease: () => opened.close().finally(() => leased.delete(id)),
      }
    },
  }

  const heldElsewhere = async (): Promise<ReadonlySet<WorkspaceId>> => {
    const held = await heldWorkspaceLocks()
    return new Set(Array.from(held).filter((id) => !leased.has(id)))
  }

  const api = createWorkspacesApi({
    catalog,
    leaseProvider,
    remover: createWorkspaceRemover(removalOps),
    heldElsewhere,
  })
  /**
   * Erase a named root, which only the kernel's mount knows: catalog workspaces are refused. The OPFS
   * root is noted before the lock, since the catalog read can wait. Noted after a clear during that
   * wait, it would be the new one, with volumes this page's lock does not guard.
   */
  const eraseCorrupt = async (name: string): Promise<void> => {
    const admit = admitOnly(await requireOpfsRoot())
    const releaseLock = await lockWorkspace(name, { wait: false })
    try {
      if (await readCatalogEntry(name, admit)) {
        throw new VfsErrnoError(
          Errno.EINVAL,
          `Workspace ${name} is in the workspace catalog; use remove() instead`,
        )
      }
      const { eraseCorruptVolume } = await import("./browser-workspace-disk.js")
      await eraseCorruptVolume(name, admit, { host, source })
    } finally {
      await releaseLock()
    }
  }

  return { ...api, eraseCorrupt }
}

let defaultApi: WorkspacesApi | undefined

const browserApi = (): WorkspacesApi => (defaultApi ??= createBrowserWorkspacesApi())

/** The page's workspaces. Nothing touches OPFS or locks until the first call. */
export const workspaces: WorkspacesApi = {
  create: (options) => browserApi().create(options),
  list: (options) => browserApi().list(options),
  inspect: (id, options) => browserApi().inspect(id, options),
  setMetadata: (id, metadata, options) => browserApi().setMetadata(id, metadata, options),
  open: (id, options) => browserApi().open(id, options),
  remove: (id, options) => browserApi().remove(id, options),
  eraseCorrupt: (name) => browserApi().eraseCorrupt(name),
  export: (id, options) => browserApi().export(id, options),
  import: (source, options) => browserApi().import(source, options),
}
