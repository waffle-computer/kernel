import { CatalogRowState, type CatalogRow } from "../diskfs/workspace-catalog.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { WorkspaceId } from "../public/types.js"

/**
 * Durable catalog state for one workspace, read under exclusive `workspace` Web Lock after the
 * Step 0 durable re-flush barrier.
 */
export interface DurableCatalogEntry {
  readonly row: CatalogRow
  /** True only when BOTH physical catalog slots durably record `state: "deleted"` for this id. */
  readonly bothSlotsDeleted: boolean
}

/**
 * Storage operations for two-slot physically authorized OPFS workspace removal and single locked
 * draft cleanup (Design §6.3 #4-5).
 */
export interface WorkspaceRemovalOps {
  /**
   * Acquire exclusive `workspace` Web Lock (`ifAvailable: true` -> EBUSY). Calls `onLocked` once
   * the lock is held, before any storage I/O.
   */
  lockExclusive(id: WorkspaceId, onLocked?: () => void): Promise<() => Promise<void>>
  /**
   * Re-read the latest catalog snapshot (running Step 0 durable re-flush barrier when needed) and
   * return `id`'s row and dual-slot completion state, or `undefined` if `id` has no row.
   */
  readDurableEntry(id: WorkspaceId, signal?: AbortSignal): Promise<DurableCatalogEntry | undefined>
  /**
   * Acquire exclusive physical `meta` SyncAccessHandle (`create: false`), verify v1 format via
   * `selectSuperblock` (throwing `UnsupportedFormatError` on newer format before changing the
   * catalog), and return a release callback that stops its worker, whose exit frees `meta`.
   * A `meta` handle a closed page's worker still holds fails `STORAGE_HANDOFF_TIMEOUT` after the
   * handoff window. When `allowUnformatted` is true (strictly for unissued `draft` cleanup), missing,
   * zero, torn or v1 `meta`, and extent files left without `meta`, are permitted, while a held
   * `meta` handle and newer `UNSUPPORTED_FORMAT` still refuse.
   */
  authorizePhysicalMeta(
    id: WorkspaceId,
    options: { readonly allowUnformatted: boolean; readonly signal?: AbortSignal },
  ): Promise<() => Promise<void>>
  /** Write `{ state: "deleting", authorized }` (with metadata `{}`) to the inactive catalog slot. */
  writeDeleting(id: WorkspaceId, authorized: boolean, signal?: AbortSignal): Promise<void>
  /** Write `{ state: "deleted" }` (with metadata `{}`) to the inactive catalog slot. */
  writeDeleted(id: WorkspaceId): Promise<void>
  /** Remove `id`'s row from the catalog strictly if it is still `state === "draft"`. */
  deleteDraftRow(id: WorkspaceId): Promise<void>
  /** Idempotently delete the volume directory of `id` (`NotFoundError` = ok). */
  removeVolumeDirectory(id: WorkspaceId): Promise<void>
}

export interface RemovalResult {
  readonly volumeId: WorkspaceId
  readonly state: typeof CatalogRowState.DELETED
  readonly resumedFromDeleting: boolean
}

/**
 * Execute two-slot physically authorized deletion under an ALREADY-HELD exclusive `workspace`
 * Web Lock:
 * 1. Re-read durable catalog row (running Step 0 re-flush barrier).
 * 2. If not yet durably authorized (`active`, `draft`, or `{ deleting, authorized: false }`):
 *    acquire exclusive `meta` SAH, verify v1 format (refusing `UNSUPPORTED_FORMAT` untouched),
 *    then while STILL holding `meta` SAH write `{ deleting, authorized: false }` (if needed)
 *    and `{ deleting, authorized: true }`, then stop the worker holding `meta` SAH.
 * 3. With that worker's exit proven and `workspace` Web Lock still held, remove the OPFS volume directory
 *    idempotently (`NotFoundError` = ok).
 * 4. Write `{ deleted }` to both catalog slots so both durably agree `deleted` and retain the ID
 *    anchor permanently.
 *
 * `signal` ends every wait up to the first `deleting` write, so an aborted removal changed nothing.
 * A removal that has written it ignores the signal and finishes.
 */
async function removeWorkspaceLocked(
  id: WorkspaceId,
  ops: WorkspaceRemovalOps,
  signal?: AbortSignal,
): Promise<RemovalResult> {
  const entry = await ops.readDurableEntry(id, signal)
  if (!entry) throw new VfsErrnoError(Errno.ENOENT, `Workspace ${id} not found`)
  if (entry.row.state === CatalogRowState.DELETED && entry.bothSlotsDeleted) {
    return { volumeId: id, state: CatalogRowState.DELETED, resumedFromDeleting: false }
  }
  const { row } = entry
  const resumedFromDeleting =
    row.state === CatalogRowState.DELETING || row.state === CatalogRowState.DELETED
  const alreadyAuthorized =
    (row.state === CatalogRowState.DELETING && row.authorized) ||
    row.state === CatalogRowState.DELETED

  if (!alreadyAuthorized) {
    const releaseMeta = await ops.authorizePhysicalMeta(id, {
      allowUnformatted: row.state === CatalogRowState.DRAFT,
      ...(signal ? { signal } : {}),
    })
    try {
      if (row.state !== CatalogRowState.DELETING) await ops.writeDeleting(id, false, signal)
      await ops.writeDeleting(id, true)
    } finally {
      await releaseMeta()
    }
  }

  await ops.removeVolumeDirectory(id)

  if (row.state !== CatalogRowState.DELETED) await ops.writeDeleted(id)
  await ops.writeDeleted(id)

  return { volumeId: id, state: CatalogRowState.DELETED, resumedFromDeleting }
}

/**
 * Acquire exclusive `workspace` Web Lock and run two-slot physically authorized deletion.
 */
export async function removeWorkspace(
  id: WorkspaceId,
  ops: WorkspaceRemovalOps,
  options: {
    readonly isMountedInRuntime?: (id: WorkspaceId) => boolean
    readonly onLocked?: () => void
    readonly signal?: AbortSignal
  } = {},
): Promise<RemovalResult> {
  if (options.isMountedInRuntime?.(id)) {
    throw new VfsErrnoError(
      Errno.EBUSY,
      `Workspace ${id} is currently mounted; detach before removing`,
    )
  }
  const releaseLock = await ops.lockExclusive(id, options.onLocked)
  try {
    return await removeWorkspaceLocked(id, ops, options.signal)
  } finally {
    await releaseLock()
  }
}

/**
 * Single locked draft-cleanup entry point (used by failed `create`/`import` under their already-held
 * exclusive `workspace` Web Lock AND by abandoned-draft sweeps after acquiring the lock):
 * 1. Re-read durable catalog row (Step 0).
 * 2. If `"active"`, `"deleted"`, missing, or indeterminate -> abort untouched!
 * 3. If `"deleting"` -> hand off to normal removal completion.
 * 4. Strictly if `"draft"` -> acquire `meta` SAH (`allowUnformatted: true`, still refusing a held
 *    `meta` handle with `STORAGE_HANDOFF_TIMEOUT` and newer `UNSUPPORTED_FORMAT`), release `meta`,
 *    remove volume directory, and remove draft row.
 *
 * Answers whether the catalog has a row for `id` at all. A missing one says nothing about the files:
 * a sweep leaves them alone.
 */
export async function cleanupDraftLocked(
  id: WorkspaceId,
  ops: WorkspaceRemovalOps,
): Promise<boolean> {
  const entry = await ops.readDurableEntry(id)
  if (!entry) return false
  if (entry.row.state === CatalogRowState.ACTIVE || entry.row.state === CatalogRowState.DELETED) {
    return true
  }
  if (entry.row.state === CatalogRowState.DELETING) {
    await removeWorkspaceLocked(id, ops)
    return true
  }
  const releaseMeta = await ops.authorizePhysicalMeta(id, { allowUnformatted: true })
  await releaseMeta()
  await ops.removeVolumeDirectory(id)
  await ops.deleteDraftRow(id)
  return true
}

/** The workspace a running `create` or `import` makes, under a random id nobody else has seen. */
export interface OwnDraft {
  readonly id: WorkspaceId
  /** It began to make the volume's directory. */
  madeFiles: boolean
  /** It began to write the row that publishes the workspace. */
  offered: boolean
}

/**
 * Clean up after the `create` or `import` that made `draft` failed, under the exclusive lock it
 * still holds. Clearing the site's data can take the row away before the directory is made, and
 * then no sweep ever finds that directory. Only its maker knows that it holds nothing of anybody's,
 * and only until the workspace may have been published.
 */
export async function discardDraftLocked(draft: OwnDraft, ops: WorkspaceRemovalOps): Promise<void> {
  const hasRow = await cleanupDraftLocked(draft.id, ops)
  if (hasRow || !draft.madeFiles || draft.offered) return
  await ops.removeVolumeDirectory(draft.id)
}

/** Backend-agnostic removal contract exposed on `WorkspacesBackendDeps`. */
export function createWorkspaceRemover(ops: WorkspaceRemovalOps): {
  remove(
    id: WorkspaceId,
    options?: { readonly onLocked?: () => void; readonly signal?: AbortSignal },
  ): Promise<void>
  cleanupDraft(id: WorkspaceId): Promise<void>
} {
  return {
    async remove(id, options) {
      await removeWorkspace(id, ops, options)
    },
    async cleanupDraft(id) {
      const releaseLock = await ops.lockExclusive(id)
      try {
        await cleanupDraftLocked(id, ops)
      } finally {
        await releaseLock()
      }
    },
  }
}
