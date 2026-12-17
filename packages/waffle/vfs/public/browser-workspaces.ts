import type { DiskfsDriver } from "../diskfs/engine.js"
import { runtimeOpfsIoHost, type OpfsIoHost, type OpfsSource } from "../diskfs/opfs-io-host.js"
import { classifyWebLockError, requireWebLocks } from "../diskfs/storage-availability.js"
import {
  CatalogRowState,
  OpfsWorkspaceCatalog,
  isIncompletePublication,
  isRowDeletedInBothSlots,
  isRowPendingRemoval,
  isVisibleRow,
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
import {
  TakeoverCoordinator,
  WORKSPACE_TAKEOVER_CHANNEL,
  broadcastCoordination,
  consentToRelease,
  releaseTimeout,
  type CoordinationChannel,
} from "../ownership/takeover.js"
import { StorageBackend } from "../types.js"
import type {
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceMetadata,
  WorkspaceReleaseHandler,
  WorkspaceSession,
  WorkspacesApi,
} from "./types.js"
import {
  closeAbandonedSession,
  createWorkspacesApi,
  startOpen,
  type DraftWorkspaceSession,
  type VolumeLeaseProvider,
  type WorkspaceCatalogStore,
  type WorkspaceOpenOptions,
} from "./workspaces.js"

export interface BrowserWorkspacesOptions {
  /** BroadcastChannel name carrying takeover requests between owners. */
  readonly channelName?: string
}

/** Internal typed seams for deterministic OPFS workspace & catalog tests. */
export interface OpfsWorkspacesTestOptions extends BrowserWorkspacesOptions {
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

/** Probe whether an exclusive owner holds `id`; shared probes never conflict with each other. */
async function probeWorkspaceFree(id: WorkspaceId): Promise<void> {
  const locks = requireWebLocks("Web Locks API is unavailable for workspace takeover")
  try {
    await locks.request(workspaceLockName(id), { mode: "shared", ifAvailable: true }, (lock) => {
      if (!lock) throw new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is open`)
    })
  } catch (error) {
    const unavailable = classifyWebLockError(error, "Workspace Web Lock probe is unavailable")
    if (unavailable) throw unavailable
    throw error
  }
}

function createRemovalOps(
  catalog: OpfsWorkspaceCatalog,
  host: OpfsIoHost,
  source: OpfsSource,
): WorkspaceRemovalOps {
  return {
    lockExclusive: (id, onLocked) =>
      lockWorkspace(id, { wait: false, ...(onLocked ? { onLocked } : {}) }),
    async readDurableEntry(id): Promise<DurableCatalogEntry | undefined> {
      const snapshot = await catalog.readDurableSnapshot()
      const row = snapshot.rows.get(id)
      if (!row) return undefined
      return { row, bothSlotsDeleted: isRowDeletedInBothSlots(id, snapshot) }
    },
    async authorizePhysicalMeta(id, { allowUnformatted }) {
      const { authorizeWorkspaceMeta } = await import("./browser-workspace-disk.js")
      return authorizeWorkspaceMeta(id, { allowUnformatted, host, source })
    },
    async writeDeleting(id, authorized) {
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
      })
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

  const insertDraftRow = (info: WorkspaceInfo): Promise<void> =>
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
    })

  const publishDraftRow = async (info: WorkspaceInfo): Promise<void> => {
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
    })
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

    async createDraftSession(workspaceName, options): Promise<DraftWorkspaceSession> {
      const info = await newWorkspaceInfo(workspaceName, {})
      const releaseLock = await lockWorkspace(info.id, { wait: false })
      let opened:
        | Awaited<ReturnType<(typeof import("./browser-workspace-disk.js"))["openWorkspaceDisk"]>>
        | undefined
      let settled = false
      const releaseOnce = async (): Promise<void> => {
        if (settled) return
        settled = true
        await releaseLock()
      }
      try {
        await insertDraftRow(info)
        await onDraftStage?.("after-draft-row", info.id)
        const { openWorkspaceDisk } = await import("./browser-workspace-disk.js")
        opened = await openWorkspaceDisk(info.id, {
          create: true,
          readOnly: false,
          wait: false,
          heldLock: true,
          ...(options?.signal ? { signal: options.signal } : {}),
          host,
          source,
        })
        await onDraftStage?.("after-format", info.id)
      } catch (error) {
        if (opened) await opened.close().catch(() => undefined)
        await cleanupDraftLocked(info.id, removalOps).catch(() => undefined)
        await releaseOnce()
        throw error
      }
      const activeDisk = opened
      let diskClosed = false
      const closeDisk = async (): Promise<void> => {
        if (diskClosed) return
        diskClosed = true
        await activeDisk.close()
      }
      return {
        info,
        lease: {
          volumeId: diskVolumeId(info.id),
          driver: activeDisk.driver,
          async syncBeforeRelease() {
            const receipt = await activeDisk.driver.sync(0n)
            return receipt.kind === "durable" ? receipt.commit : 0n
          },
          releaseLease: closeDisk,
        },
        async publish() {
          await closeDisk()
          await publishDraftRow(info)
          await releaseOnce()
          return info
        },
        async abort() {
          try {
            await closeDisk().catch(() => undefined)
            await cleanupDraftLocked(info.id, removalOps).catch(() => undefined)
          } finally {
            await releaseOnce()
          }
        },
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

    async canOpenRecord(id) {
      const snapshot = await catalog.readSnapshot()
      return isVisibleRow(snapshot.rows.get(id))
    },

    async getPublishedRecordLocked(id) {
      const snapshot = await catalog.readSnapshot()
      const row = snapshot.rows.get(id)
      if (!isVisibleRow(row) || isIncompletePublication(id, snapshot)) return undefined
      return rowInfo(row)
    },
  }
}

/** The session's release handler and its checked timeout, resolved once when it opens. */
interface SessionRelease {
  readonly handler: WorkspaceReleaseHandler | undefined
  readonly timeoutMs: number
}

function serveTakeover(
  name: string,
  session: WorkspaceSession,
  driver: DiskfsDriver,
  release: SessionRelease,
): WorkspaceSession {
  const channel = broadcastCoordination(name)
  if (!channel) return session
  try {
    return serveOnChannel(channel, session, driver, release)
  } catch (error) {
    channel.close()
    throw error
  }
}

function serveOnChannel(
  channel: CoordinationChannel,
  session: WorkspaceSession,
  driver: DiskfsDriver,
  release: SessionRelease,
): WorkspaceSession {
  const coordinator = new TakeoverCoordinator(channel)
  const { handler, timeoutMs } = release
  let closing: Promise<void> | undefined
  let closed = false
  let retiring: Promise<void> | undefined
  let consenting: Promise<void> | undefined
  const consent = (): Promise<void> => {
    if (!handler || closing) return Promise.resolve()
    consenting ??= consentToRelease(handler, session.volume, timeoutMs).catch((error: unknown) => {
      consenting = undefined
      throw error
    })
    return consenting
  }
  const closeSession = (): Promise<void> =>
    (closing ??= session.close().finally(() => {
      closed = true
    }))
  const retireChannel = (): Promise<void> =>
    (retiring ??= closeSession()
      .catch(() => undefined)
      .then(() => coordinator.answered())
      .then(() => {
        coordinator.close()
        channel.close()
      }))
  coordinator.registerOwner({
    ownerId: crypto.randomUUID(),
    ownsVolume: (volume) => volume === session.volume && !closed,
    drainAndRelease: async () => {
      await consent()
      void retireChannel()
      await closeSession()
      const receipt = driver.releaseReceipt
      if (!receipt) throw new VfsErrnoError(Errno.EIO, "The workspace's final commit failed")
      return receipt
    },
  })
  return {
    ...session,
    close: async () => {
      try {
        await closeSession()
      } finally {
        await retireChannel()
      }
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
    withWriter: (run) => host.withCatalogWorker(run, source),
  }
}

/**
 * Browser-backed OPFS workspaces: a crash-atomic two-slot OPFS catalog, diskfs volumes on
 * `OpfsExtentDisk` borrowed from the page's single `OpfsIoHost` under the workspace's exclusive
 * Web Lock, takeover over `BroadcastChannel`, and two-slot physically authorized deletion.
 */
export function createBrowserWorkspacesApi(options: BrowserWorkspacesOptions = {}): WorkspacesApi {
  return createOpfsWorkspacesApi(options)
}

export function createOpfsWorkspacesApi(options: OpfsWorkspacesTestOptions = {}): WorkspacesApi {
  const channelName = options.channelName ?? WORKSPACE_TAKEOVER_CHANNEL
  const host = options.opfsHost ?? runtimeOpfsIoHost
  const source = options.opfsSource ?? {}
  const catalogStorage = options.catalogStorage ?? createBrowserCatalogStorage(host, source)
  const opfsCatalog = new OpfsWorkspaceCatalog(catalogStorage)
  const removalOps = createRemovalOps(opfsCatalog, host, source)
  const catalog = createCatalogStore(opfsCatalog, removalOps, host, source, options.onDraftStage)

  /** The driver under each workspace's exclusive lease, only while the lease is held. */
  const leased = new Map<WorkspaceId, DiskfsDriver>()

  const leaseProvider: VolumeLeaseProvider = {
    async acquire(id, { tryOnly, readOnly, signal }) {
      const { openWorkspaceDisk } = await import("./browser-workspace-disk.js")
      const opened = await openWorkspaceDisk(id, {
        create: false,
        readOnly,
        wait: !tryOnly,
        ...(signal ? { signal } : {}),
        beforeOpen: async () => {
          const snapshot = await opfsCatalog.readSnapshot()
          const row = snapshot.rows.get(id)
          if (!isVisibleRow(row)) return
          if (!readOnly || isIncompletePublication(id, snapshot)) {
            const confirmed = await opfsCatalog.ensureDurablePublication(id)
            if (!confirmed) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
          }
        },
        host,
        source,
      })
      leased.set(id, opened.driver)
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

  const coordinationChannel = broadcastCoordination(channelName)
  const heldElsewhere = async (): Promise<ReadonlySet<WorkspaceId>> => {
    const held = await heldWorkspaceLocks()
    return new Set(Array.from(held).filter((id) => !leased.has(id)))
  }

  const openServed = async (
    id: WorkspaceId,
    openOptions: WorkspaceOpenOptions,
  ): Promise<WorkspaceSession> => {
    const release = {
      handler: openOptions.onReleaseRequest,
      timeoutMs: releaseTimeout(openOptions),
    }
    const session = await api.open(id, openOptions)
    try {
      return serveTakeover(channelName, session, leased.get(id)!, release)
    } catch (error) {
      closeAbandonedSession(session)
      throw error
    }
  }

  const api = createWorkspacesApi({
    catalog,
    leaseProvider,
    remover: createWorkspaceRemover(removalOps),
    heldElsewhere,
    ...(coordinationChannel
      ? { takeover: { channel: coordinationChannel, probeFree: probeWorkspaceFree } }
      : {}),
  })
  /** Erase a named root, which only the kernel's mount knows: catalog workspaces are refused. */
  const eraseCorrupt = async (name: string): Promise<void> => {
    const releaseLock = await lockWorkspace(name, { wait: false })
    try {
      if ((await opfsCatalog.readSnapshot()).rows.has(name)) {
        throw new VfsErrnoError(
          Errno.EINVAL,
          `Workspace ${name} is in the workspace catalog; use remove() instead`,
        )
      }
      const { eraseCorruptVolume } = await import("./browser-workspace-disk.js")
      await eraseCorruptVolume(name, { host, source })
    } finally {
      await releaseLock()
    }
  }

  return {
    ...api,
    open: (id, openOptions) => startOpen(openOptions, (read) => openServed(id, read)),
    eraseCorrupt,
  }
}

let defaultApi: WorkspacesApi | undefined

const browserApi = (): WorkspacesApi => (defaultApi ??= createBrowserWorkspacesApi())

function withBrowserApi<T>(use: (api: WorkspacesApi) => Promise<T>): Promise<T> {
  try {
    return use(browserApi())
  } catch (error) {
    return Promise.reject(error as Error)
  }
}

/** The page's workspaces. Nothing touches OPFS, locks or channels until the first call. */
export const workspaces: WorkspacesApi = {
  create: (options) => withBrowserApi((api) => api.create(options)),
  list: (options) => withBrowserApi((api) => api.list(options)),
  inspect: (id, options) => withBrowserApi((api) => api.inspect(id, options)),
  setMetadata: (id, metadata, options) =>
    withBrowserApi((api) => api.setMetadata(id, metadata, options)),
  open: (id, options) => withBrowserApi((api) => api.open(id, options)),
  requestTakeover: (id, options) => withBrowserApi((api) => api.requestTakeover(id, options)),
  remove: (id, options) => withBrowserApi((api) => api.remove(id, options)),
  eraseCorrupt: (name) => withBrowserApi((api) => api.eraseCorrupt(name)),
  export: (id, options) => browserApi().export(id, options),
  import: (source, options) => withBrowserApi((api) => api.import(source, options)),
}
