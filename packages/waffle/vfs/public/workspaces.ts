import { omittedOr } from "../../core/control/omitted.js"
import type { ArchiveMetadata } from "../archive/format.js"
import { CorruptDiskError } from "../diskfs/format.js"
import { isStorageUnavailableError } from "../diskfs/storage-availability.js"
import { WorkspaceBusy } from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  DEFAULT_TAKEOVER_GRACE_MS,
  TakeoverCoordinator,
  TakeoverDeclinedError,
  type CoordinationChannel,
} from "../ownership/takeover.js"
import { UnsupportedFormatError } from "../runtime-error.js"
import type { CommitReceipt, FilesystemDriver, InodeId, VolumeId } from "../types.js"
import type {
  ArchiveLimits,
  WorkspaceId,
  WorkspaceInfo,
  WorkspaceListing,
  WorkspaceMetadata,
  WorkspaceReadOptions,
  WorkspaceRemovalResult,
  WorkspaceSession,
  WorkspacesApi,
} from "./types.js"
import { checkedWorkspaceMetadata } from "./workspace-metadata.js"

/** Exclusive authority over one workspace's storage, held while it is open. */
export interface AcquiredVolumeLease {
  readonly volumeId: VolumeId
  readonly driver: FilesystemDriver
  /** Durable commit watermark, taken before a writable lease releases. */
  syncBeforeRelease?(): Promise<bigint>
  /** Release the underlying exclusive authority (closes extents first, meta last). */
  releaseLease(): Promise<void>
}

export interface VolumeLeaseProvider {
  /** `signal` withdraws a lease request still waiting for the volume, such as a queued lock. */
  acquire(
    volumeId: VolumeId,
    options: {
      readonly tryOnly: boolean
      readonly readOnly: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<AcquiredVolumeLease>
}

/**
 * Continuous-lock draft session for `import()`: acquires exclusive workspace ownership BEFORE
 * inserting the draft row and holds it continuously through formatting, import, and publication
 * or locked `cleanupDraft`.
 */
export interface DraftWorkspaceSession {
  readonly info: WorkspaceInfo
  readonly lease: AcquiredVolumeLease
  /** Close the open driver and publish the draft row to `"active"` under the same held lock. */
  publish(): Promise<WorkspaceInfo>
  /** Close the open driver and run locked `cleanupDraft` under the same held lock. */
  abort(): Promise<void>
}

export interface WorkspaceCatalogStore {
  /** Issue and format a workspace whose record starts at `metadataVersion` 1. */
  createRecord(name: string, metadata: WorkspaceMetadata): Promise<WorkspaceInfo>
  /**
   * Replace `id`'s published record with `change(record)` in one atomic step, and return it.
   * Fails ENOENT when `id` is not published; a throwing `change` writes nothing.
   */
  updateRecord(
    id: WorkspaceId,
    change: (info: WorkspaceInfo) => WorkspaceInfo,
  ): Promise<WorkspaceInfo>
  /**
   * Optional continuous-lock draft session used by browser OPFS workspaces so no unlocked gap
   * exists between draft insertion, formatting, archive import, publication, and draft cleanup.
   */
  createDraftSession?(
    name: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<DraftWorkspaceSession>
  createDraftRecord(name: string): Promise<WorkspaceInfo>
  /** The published records, plus unfinished removals and abandoned drafts found in the same read. */
  listRecords(): Promise<WorkspaceCatalogListing>
  getRecord(id: WorkspaceId): Promise<WorkspaceInfo | undefined>
  publishImportedRecord(info: WorkspaceInfo): Promise<void>
  deleteDraftRecord(id: WorkspaceId): Promise<void>
}

/** One read of the catalog. */
export interface WorkspaceCatalogListing {
  readonly records: readonly WorkspaceInfo[]
  /**
   * Ids whose removal started and never finished across both slots. They are hidden from `records`,
   * so only this read can find them.
   */
  readonly pendingRemovals: readonly WorkspaceId[]
  /** Draft ids left behind by an interrupted creator/importer, eligible for non-blocking sweep. */
  readonly pendingDrafts?: readonly WorkspaceId[]
}

/** How `requestTakeover` reaches other owners and sees a workspace freed. */
export interface WorkspaceTakeoverDeps {
  readonly channel: CoordinationChannel
  /**
   * Resolves when no owner holds `id`'s exclusive lock, failing EBUSY otherwise. Opens no
   * storage: the owner may hold the workspace on a backend this API never opens.
   */
  probeFree(id: WorkspaceId): Promise<void>
}

/** Backend-supplied workspace removal and abandoned-draft cleanup hooks. */
export interface WorkspaceRemover {
  remove(id: WorkspaceId, options?: { readonly onLocked?: () => void }): Promise<void>
  cleanupDraft?(id: WorkspaceId): Promise<void>
}

export interface WorkspacesBackendDeps {
  readonly catalog: WorkspaceCatalogStore
  readonly leaseProvider: VolumeLeaseProvider
  /**
   * The workspaces other owners hold now, read without taking anything. Without it, `list()`
   * and `inspect()` report every workspace as not open elsewhere.
   */
  readonly heldElsewhere?: () => Promise<ReadonlySet<WorkspaceId>>
  readonly takeover?: WorkspaceTakeoverDeps
  readonly remover?: WorkspaceRemover
  readonly restoreMetadata?: (
    lease: AcquiredVolumeLease,
    inode: InodeId,
    metadata: ArchiveMetadata,
  ) => Promise<void>
}

const OPEN_ABORTED = "Workspace open aborted"

export type WorkspaceOpenOptions = NonNullable<Parameters<WorkspacesApi["open"]>[1]>

/**
 * Read every open option but `signal` exactly once into a plain object, given the `signal` the
 * caller already read. A getter can then neither change an option partway through an open nor
 * throw after work has begun.
 */
function readOpenOptions(
  options: WorkspaceOpenOptions,
  signal: AbortSignal | undefined,
): WorkspaceOpenOptions {
  const { writable, onBusy, onReleaseRequest, releaseTimeoutMs } = options
  return {
    ...(writable === undefined ? {} : { writable }),
    ...(onBusy === undefined ? {} : { onBusy }),
    ...(signal === undefined ? {} : { signal }),
    ...(onReleaseRequest === undefined ? {} : { onReleaseRequest }),
    ...(releaseTimeoutMs === undefined ? {} : { releaseTimeoutMs }),
  }
}

/**
 * Run `open` over the caller's options, each read once before any work starts. `signal` is read
 * and checked first: anything but an `AbortSignal` rejects with a TypeError and is never touched
 * again, and an option getter that throws still gives way to an abort that already fired. Every
 * outcome settles through `settleOpen`, and nothing throws synchronously.
 */
export function startOpen(
  options: WorkspaceOpenOptions | undefined,
  open: (options: WorkspaceOpenOptions) => Promise<WorkspaceSession>,
): Promise<WorkspaceSession> {
  let signal: AbortSignal | undefined
  try {
    signal = checkedSignal(options?.signal)
  } catch (error) {
    return Promise.reject(error as Error)
  }
  let opening: Promise<WorkspaceSession>
  try {
    const read = options === undefined ? {} : readOpenOptions(options, signal)
    opening = open(read)
  } catch (error) {
    opening = Promise.reject(error as Error)
  }
  return settleOpen(opening, signal)
}

function checkedSignal(signal: unknown): AbortSignal | undefined {
  if (signal === undefined || signal instanceof AbortSignal) return signal
  throw new TypeError("Workspace open option `signal` must be an AbortSignal")
}

/**
 * Run a cleanup nobody waits on. A synchronous throw and a rejection are both swallowed: the
 * caller has already settled, so neither may surface as an unhandled rejection.
 */
function quietly(cleanup: () => Promise<unknown>): void {
  try {
    void Promise.resolve(cleanup()).catch(() => undefined)
  } catch {
    // The caller has settled; a failed cleanup has no one left to report to.
  }
}

export function closeAbandonedSession(session: WorkspaceSession): void {
  quietly(() => session.close())
}

function releaseAbandonedLease(lease: AcquiredVolumeLease): void {
  quietly(() => lease.releaseLease())
}

/**
 * Settle a workspace open for its caller. While `signal` has aborted before this settles, the
 * caller gets EINTR whatever the open did: an opened session is closed, and a failure that raced
 * the abort (a missing record, a failed read) gives way to it. An abort after this settles is
 * the caller's to handle on the session it holds.
 */
async function settleOpen(
  opening: Promise<WorkspaceSession>,
  signal: AbortSignal | undefined,
): Promise<WorkspaceSession> {
  let session: WorkspaceSession
  try {
    session = await opening
  } catch (error) {
    if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED)
    throw error
  }
  if (!signal?.aborted) return session
  closeAbandonedSession(session)
  throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED)
}

/**
 * Settle with `work`, or reject EINTR as soon as `signal` aborts. A value that arrives after the
 * abort goes to `discard`, so nothing `work` acquired outlives the cancelled caller.
 */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  message: string,
  discard?: (late: T) => void,
): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const cancel = (): void => reject(new VfsErrnoError(Errno.EINTR, message))
    if (signal.aborted) cancel()
    const watched = AbortSignal.any([signal])
    const onAbort = (): void => {
      if (signal.aborted) cancel()
    }
    watched.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        watched.removeEventListener("abort", onAbort)
        if (!signal.aborted) {
          resolve(value)
          return
        }
        discardQuietly(discard, value)
        cancel()
      },
      (error: unknown) => {
        watched.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

/** Hand a value that arrived after the abort to `discard`; a throwing discard stays contained. */
function discardQuietly<T>(discard: ((late: T) => void) | undefined, value: T): void {
  try {
    discard?.(value)
  } catch {
    // The caller already has EINTR; nothing is left to report a failed discard to.
  }
}

function shouldEscapeTakeover(error: unknown): boolean {
  return (
    isStorageUnavailableError(error) ||
    error instanceof UnsupportedFormatError ||
    error instanceof CorruptDiskError ||
    (error instanceof VfsErrnoError && error.errno === Errno.EINTR)
  )
}

/**
 * Create the standalone `@waffle-os/runtime/workspaces` API surface (Spec §12).
 * - `list()` and `inspect(id)` read the catalog, and who holds each workspace only when asked for
 *   `liveness`. They never open disk handles or take a lease.
 * - `open(id)` reuses the same engine under the exclusive volume lease, rechecks catalog visibility
 *   under the lock, and honors `signal`.
 * - `export()` and `import()` dynamically load `../archive/index.js` on demand, release leases
 *   on every failure path, spill paged maps to driver-backed unlinked storage, and clean up
 *   abandoned drafts through a single locked cleanup path.
 */
export function createWorkspacesApi(deps: WorkspacesBackendDeps): WorkspacesApi {
  const ownerId = Symbol("waffle-workspaces")

  const acquireWithSignal = async (
    volumeId: WorkspaceId,
    options: {
      readonly tryOnly: boolean
      readonly readOnly: boolean
      readonly signal?: AbortSignal
    },
  ): Promise<AcquiredVolumeLease> => {
    if (options.signal?.aborted) throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED)
    const acquirePromise = deps.leaseProvider.acquire(volumeId, options)
    return untilAborted(acquirePromise, options.signal, OPEN_ABORTED, releaseAbandonedLease)
  }

  /** Every step of open() but its settlement, which `settleOpen` owns. */
  const openWorkspace = async (
    id: WorkspaceId,
    options: WorkspaceOpenOptions,
  ): Promise<WorkspaceSession> => {
    const signal = options?.signal
    if (signal?.aborted) throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED)
    const initial = await untilAborted(deps.catalog.getRecord(id), signal, OPEN_ABORTED)
    if (!initial) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
    const { openWorkspaceSession } = await untilAborted(
      import("./workspace-session.js"),
      signal,
      OPEN_ABORTED,
    )
    const readOnly = options?.writable === false
    const lease = await acquireWithSignal(initial.id, {
      tryOnly: options?.onBusy !== WorkspaceBusy.WAIT,
      readOnly,
      ...(signal ? { signal } : {}),
    })
    if (signal?.aborted) {
      releaseAbandonedLease(lease)
      throw new VfsErrnoError(Errno.EINTR, OPEN_ABORTED)
    }
    // Recheck catalog row visibility under the held exclusive workspace lease.
    let info: WorkspaceInfo | undefined
    try {
      info = await untilAborted(deps.catalog.getRecord(id), signal, OPEN_ABORTED)
      if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
    } catch (error) {
      await lease.releaseLease().catch(() => {})
      throw error
    }
    return untilAborted(
      openWorkspaceSession(ownerId, info, lease, readOnly),
      signal,
      OPEN_ABORTED,
      closeAbandonedSession,
    )
  }

  /** No owner answered: open the idle volume read-only under a lease and read its durable commit. */
  const commitOfIdleVolume = async (id: WorkspaceId): Promise<CommitReceipt> => {
    const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: true })
    try {
      const synced = await lease.driver.sync(0n)
      if (synced.kind === "durable") return synced
      const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n
      return { kind: "durable", volume: lease.volumeId, commit, throughMutation: commit }
    } finally {
      await lease.releaseLease()
    }
  }

  const heldElsewhere = (): Promise<ReadonlySet<WorkspaceId>> =>
    deps.heldElsewhere?.() ?? Promise.resolve(new Set())

  /** Removals this API resumed on its own, by id, until deletion finishes. */
  const resumed = new Map<WorkspaceId, ResumedRemoval>()
  /** Abandoned draft sweeps currently running in the background. */
  const sweepingDrafts = new Set<WorkspaceId>()

  const resumeRemoval = async (id: WorkspaceId, remover: WorkspaceRemover): Promise<void> => {
    const locked = Promise.withResolvers<void>()
    void locked.promise.catch(() => undefined)
    const outcome = Promise.resolve().then(() =>
      remover.remove(id, { onLocked: () => locked.resolve() }),
    )
    void outcome.then(
      () => locked.resolve(),
      (error: unknown) => locked.reject(error),
    )
    const done = outcome.finally(() => resumed.delete(id))
    void done.catch(() => undefined)
    resumed.set(id, { locked: locked.promise, done, claimed: false })
    await done
  }

  const sweepDraft = async (id: WorkspaceId, remover: WorkspaceRemover): Promise<void> => {
    if (!remover.cleanupDraft) return
    sweepingDrafts.add(id)
    try {
      await remover.cleanupDraft(id)
    } finally {
      sweepingDrafts.delete(id)
    }
  }

  /**
   * Finish removals and abandoned drafts a closed page left behind, each under exclusive
   * workspace authority. Busy entries fail EBUSY immediately and wait for a later sweep.
   */
  const runBackgroundSweeps = (
    pendingRemovals: readonly WorkspaceId[],
    pendingDrafts: readonly WorkspaceId[] | undefined,
  ): void => {
    const remover = deps.remover
    if (!remover) return
    for (const id of pendingRemovals) {
      if (resumed.has(id)) continue
      void resumeRemoval(id, remover).catch(() => undefined)
    }
    if (!pendingDrafts || !remover.cleanupDraft) return
    for (const id of pendingDrafts) {
      if (resumed.has(id) || sweepingDrafts.has(id)) continue
      void sweepDraft(id, remover).catch(() => undefined)
    }
  }

  /** A scan that fails, even synchronously, never fails the `create` that published first. */
  const sweepAfterCreate = async (): Promise<void> => {
    const listing = await deps.catalog.listRecords()
    runBackgroundSweeps(listing.pendingRemovals, listing.pendingDrafts)
  }

  const runImportOnLease = async (
    source: ReadableStream<Uint8Array>,
    lease: AcquiredVolumeLease,
    archive: ArchiveModule,
    options: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
  ): Promise<void> => {
    const inodeSpill = new archive.DriverFileSpillBacking(lease.driver)
    const metaSpill = new archive.DriverFileSpillBacking(lease.driver)
    await archive.importWorkspaceArchive(
      source,
      {
        driver: lease.driver,
        ...(deps.restoreMetadata
          ? { restoreMetadata: (ino, meta) => deps.restoreMetadata!(lease, ino, meta) }
          : {}),
        commitDurable: async () => {
          const res = await lease.driver.sync(0n)
          if (res.kind !== "durable") {
            throw new VfsErrnoError(
              Errno.EIO,
              "Workspace import target did not produce a durable commit receipt",
            )
          }
          return res
        },
        abortCleanup: async () => {},
      },
      {
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.limits !== undefined ? { limits: options.limits } : {}),
        inodeMapBacking: inodeSpill,
        metadataLogBacking: metaSpill,
      },
    )
  }

  return {
    async create(options: {
      readonly name: string
      readonly metadata?: WorkspaceMetadata
    }): Promise<WorkspaceInfo> {
      if (options.name.trim().length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Workspace name must be non-empty")
      }
      const info = await deps.catalog.createRecord(
        options.name,
        checkedWorkspaceMetadata(omittedOr(options.metadata, {})),
      )
      if (deps.remover) void sweepAfterCreate().catch(() => undefined)
      return info
    },

    async list(options?: WorkspaceReadOptions): Promise<readonly WorkspaceListing[]> {
      const { records, pendingRemovals, pendingDrafts } = await deps.catalog.listRecords()
      runBackgroundSweeps(pendingRemovals, pendingDrafts)
      if (!options?.liveness || records.length === 0) return records
      const held = await heldElsewhere()
      return records.map((info) => ({ ...info, openElsewhere: held.has(info.id) }))
    },

    async inspect(id: WorkspaceId, options?: WorkspaceReadOptions): Promise<WorkspaceListing> {
      const record = await deps.catalog.getRecord(id)
      if (!record) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
      if (!options?.liveness) return record
      return { ...record, openElsewhere: (await heldElsewhere()).has(id) }
    },

    async setMetadata(
      id: WorkspaceId,
      metadata: WorkspaceMetadata,
      options?: { readonly ifVersion?: number },
    ): Promise<WorkspaceInfo> {
      const checked = checkedWorkspaceMetadata(metadata)
      const ifVersion = options?.ifVersion
      return deps.catalog.updateRecord(id, (info) => {
        if (ifVersion !== undefined && ifVersion !== info.metadataVersion) {
          throw new VfsErrnoError(
            Errno.ESTALE,
            `Workspace ${id} metadata is at version ${info.metadataVersion}, not ${ifVersion}`,
          )
        }
        return { ...info, metadata: checked, metadataVersion: info.metadataVersion + 1 }
      })
    },

    open(id, options) {
      return startOpen(options, (read) => openWorkspace(id, read))
    },

    async requestTakeover(
      id: WorkspaceId,
      options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
    ): Promise<
      | { readonly status: "released"; readonly lastCommit: CommitReceipt }
      | { readonly status: "busy"; readonly reason: "unresponsive" | "flush-failed" | "declined" }
    > {
      const takeover = deps.takeover
      if (!takeover) return { status: "busy", reason: "unresponsive" }
      const graceMs = options?.timeoutMs ?? DEFAULT_TAKEOVER_GRACE_MS
      const coordinator = new TakeoverCoordinator(takeover.channel)
      const probe = async (): Promise<void> => {
        if (options?.signal?.aborted) throw new VfsErrnoError(Errno.EINTR, "Takeover aborted")
        await takeover.probeFree(id)
      }
      try {
        const { released } = await coordinator.requestRelease(
          id,
          `ws-takeover-${Date.now()}`,
          probe,
          { graceMs },
        )
        return { status: "released", lastCommit: released ?? (await commitOfIdleVolume(id)) }
      } catch (err) {
        if (err instanceof TakeoverDeclinedError) {
          return { status: "busy", reason: err.reason }
        }
        if (shouldEscapeTakeover(err)) throw err
        return { status: "busy", reason: "unresponsive" }
      } finally {
        coordinator.close()
      }
    },

    async remove(
      id: WorkspaceId,
      options?: { readonly signal?: AbortSignal },
    ): Promise<WorkspaceRemovalResult> {
      if (options?.signal?.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Workspace removal aborted")
      }
      if (!deps.remover) {
        throw new VfsErrnoError(Errno.ENOTSUP, "Workspace removal backend is not configured")
      }
      const sweeping = resumed.get(id)
      if (sweeping?.claimed) {
        throw new VfsErrnoError(Errno.EBUSY, `Workspace ${id} is being removed`)
      }
      if (sweeping) sweeping.claimed = true
      const joined = sweeping && (await joinResumed(sweeping))
      if (joined) return joined
      if (options?.signal?.aborted) {
        throw new VfsErrnoError(Errno.EINTR, "Workspace removal aborted")
      }
      await deps.remover.remove(id)
      return { status: "deleted" }
    },

    export(
      id: WorkspaceId,
      options?: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
    ): ReadableStream<Uint8Array> {
      return exportWorkspaceStream(deps, id, options)
    },

    async import(
      source: ReadableStream<Uint8Array>,
      options: {
        readonly name: string
        readonly signal?: AbortSignal
        readonly limits?: Partial<ArchiveLimits>
      },
    ): Promise<WorkspaceInfo> {
      if (options.name.trim().length === 0) {
        throw new VfsErrnoError(Errno.EINVAL, "Workspace name must be non-empty")
      }
      const archive = await import("../archive/index.js")
      archive.resolveArchiveLimits(options.limits)
      if (options.signal?.aborted) {
        throw new archive.ArchiveError("ABORTED", "Archive import aborted")
      }
      if (deps.catalog.createDraftSession) {
        const draft = await deps.catalog.createDraftSession(
          options.name,
          options.signal ? { signal: options.signal } : {},
        )
        try {
          await runImportOnLease(source, draft.lease, archive, options)
          return await draft.publish()
        } catch (err) {
          await draft.abort().catch(() => undefined)
          throw err
        }
      }
      const draft = await deps.catalog.createDraftRecord(options.name)
      let lease: AcquiredVolumeLease | undefined
      let published = false
      try {
        lease = await acquireWithSignal(draft.id, {
          tryOnly: true,
          readOnly: false,
          ...(options.signal ? { signal: options.signal } : {}),
        })
        await runImportOnLease(source, lease, archive, options)
        await deps.catalog.publishImportedRecord(draft)
        published = true
        return draft
      } catch (err) {
        if (lease) {
          const toRelease = lease
          lease = undefined
          await toRelease.releaseLease().catch(() => undefined)
        }
        await deps.catalog.deleteDraftRecord(draft.id).catch(() => undefined)
        throw err
      } finally {
        if (lease && published) await lease.releaseLease()
      }
    },
  }
}

type ArchiveModule = typeof import("../archive/index.js")

/** A removal the API resumed on its own, while deletion runs. */
interface ResumedRemoval {
  /** Resolves once the removal holds the workspace's exclusive lock; rejects if refused. */
  readonly locked: Promise<void>
  /** Settles once deletion finishes, the lock is released and the API forgets it. */
  readonly done: Promise<void>
  /** Whether a `remove(id)` caller has taken this removal over. */
  claimed: boolean
}

/**
 * The resumed removal's result for the `remove(id)` caller that claimed it. A failure after the
 * lock was held is the caller's failure, and so is any failure to take it other than a refusal.
 * A removal refused the lock (EBUSY) yields undefined, so the caller removes the workspace itself
 * and sees that refusal directly.
 */
async function joinResumed(removal: ResumedRemoval): Promise<WorkspaceRemovalResult | undefined> {
  const refused = await removal.locked.then(
    () => false,
    (error: unknown) => {
      if (error instanceof VfsErrnoError && error.errno === Errno.EBUSY) return true
      throw error
    },
  )
  if (refused) return undefined
  await removal.done
  return { status: "deleted" }
}

interface ExportStreamState {
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  release: (() => Promise<void>) | undefined
  pulling: boolean
  abandoning: Promise<void> | undefined
}

function exportAborted(archive: ArchiveModule): Error {
  return new archive.ArchiveError("ABORTED", "Archive export aborted")
}

async function releaseExportLease(state: ExportStreamState): Promise<void> {
  const release = state.release
  state.release = undefined
  if (release) await release()
}

async function closeAbandonedExport(
  state: ExportStreamState,
  controller: ReadableStreamDefaultController<Uint8Array>,
  reason: Error,
): Promise<void> {
  try {
    await state.reader?.cancel(reason)
  } finally {
    await releaseExportLease(state)
    controller.error(reason)
  }
}

/**
 * Abandon an export that is not mid-pull: close the archive, drop the lease, then error the
 * stream, so a consumer never observes the abort while the workspace is still held.
 */
function abandonExport(
  state: ExportStreamState,
  controller: ReadableStreamDefaultController<Uint8Array>,
  reason: Error,
): Promise<void> {
  if (state.abandoning) return state.abandoning
  if (!state.release || state.pulling) return Promise.resolve()
  state.abandoning = closeAbandonedExport(state, controller, reason)
  return state.abandoning
}

/**
 * Stream one workspace as a `WAFDA001` archive under the exclusive volume lease. Rechecks catalog
 * row visibility under the lease before starting the stream.
 */
function exportWorkspaceStream(
  deps: WorkspacesBackendDeps,
  id: WorkspaceId,
  options: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> } = {},
): ReadableStream<Uint8Array> {
  const signal = options.signal
  const state: ExportStreamState = {
    reader: undefined,
    release: undefined,
    pulling: false,
    abandoning: undefined,
  }
  let archive: ArchiveModule | undefined

  return new ReadableStream<Uint8Array>(
    {
      async start(controller) {
        const info = await deps.catalog.getRecord(id)
        if (!info) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
        const loaded = await import("../archive/index.js")
        archive = loaded
        loaded.resolveArchiveLimits(options.limits)
        if (signal?.aborted) throw exportAborted(loaded)
        const lease = await deps.leaseProvider.acquire(id, { tryOnly: true, readOnly: true })
        state.release = () => lease.releaseLease()
        try {
          if (signal?.aborted) throw exportAborted(loaded)
          const fresh = await deps.catalog.getRecord(id)
          if (!fresh) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
          const commit = lease.syncBeforeRelease ? await lease.syncBeforeRelease() : 0n
          const stream = loaded.exportWorkspaceArchive(
            { driver: lease.driver, sourceUuid: fresh.id, commit },
            options,
          )
          state.reader = stream.getReader()
        } catch (err) {
          await releaseExportLease(state)
          throw err
        }
        if (!signal) return
        const onAbort = (): void => void abandonExport(state, controller, exportAborted(loaded))
        signal.addEventListener("abort", onAbort, { once: true })
        const release = state.release
        state.release = async () => {
          signal.removeEventListener("abort", onAbort)
          await release()
        }
      },
      async pull(controller) {
        if (state.abandoning) return state.abandoning
        if (!state.reader) return
        state.pulling = true
        try {
          const next = await state.reader.read()
          if (next.done) {
            await releaseExportLease(state)
            controller.close()
            return
          }
          controller.enqueue(next.value)
        } catch (err) {
          await releaseExportLease(state)
          throw err
        } finally {
          state.pulling = false
        }
        if (signal?.aborted && archive) {
          await abandonExport(state, controller, exportAborted(archive))
        }
      },
      async cancel() {
        try {
          await state.reader?.cancel()
        } finally {
          await releaseExportLease(state)
        }
      },
    },
    { highWaterMark: 1 },
  )
}
