import type { RetainedDirRef } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { ContextKey, OpenOptions } from "../types.js"
import type { ImageRecord } from "./image-record.js"
import type { ProcessFdTable } from "./ofd.js"
import type { FsContext } from "./process-table.js"
import {
  collectForkSnapshotEntries,
  type StageForkSlot,
  type StageGuestFdSpec,
  type StageVfsEntry,
} from "./staged-open.js"
import type { TaskBinding } from "./task-binding.js"

/** Ordered `posix_spawn` file action applied to a staged successor context (I6). */
export type StageFileAction =
  | {
      readonly kind: "open"
      readonly targetFd: number
      readonly path: string
      readonly options: OpenOptions
      readonly cloexec: boolean
      readonly nonBlock: boolean
      readonly rights?: bigint
      /** Requested WASI base rights for the opened descriptor (capped by root inheriting rights). */
      readonly wasiRightsBase?: bigint
      /** Requested WASI inheriting rights for the opened descriptor. */
      readonly wasiRightsInheriting?: bigint
      /** Live staged kernel fd proving root (`/`) namespace authority at this action. */
      readonly rootFd?: number
      /** Guest number to hide during lookup and rebind on success in exact descriptor mode. */
      readonly guestFd?: number
    }
  | { readonly kind: "close"; readonly fd: number }
  | {
      readonly kind: "dup2"
      readonly oldFd: number
      readonly newFd: number
      /** The guest number `newFd` stands for in exact descriptor mode; `RLIMIT_NOFILE` bounds it. */
      readonly guestFd?: number
    }
  | { readonly kind: "chdir"; readonly path: string; readonly rootFd?: number }
  | { readonly kind: "fchdir"; readonly fd: number; readonly rootFd?: number }
  | { readonly kind: "closefrom"; readonly lowFd: number }
  | { readonly kind: "guestClose"; readonly fd: number }
  | {
      readonly kind: "guestDup2"
      readonly oldFd: number
      readonly newFd: number
      readonly kernelFd?: number
    }
  | { readonly kind: "guestCloseFrom"; readonly lowFd: number }

/** Implicit runtime-managed preopen installed after `FD_CLOEXEC` descriptors drop. */
export interface StagePreopenSpec {
  readonly path: string
  readonly minFd?: number
  readonly rights?: bigint
}

/** Expected parent grant `(fd, slotIncarnation)` verified atomically before `stageContext` clones. */
export interface StageExpectedGrant {
  readonly fd: number
  readonly slotIncarnation: number
}

/** Full context staging request: snapshot all descriptors, apply file actions, drop CLOEXEC, install preopens. */
export interface StageContextRequest {
  readonly parentContextKey: ContextKey
  readonly childContextKey: ContextKey
  /** The new task a spawned child runs for; `sameTask` successors keep their parent's. */
  readonly task?: TaskBinding
  readonly sameTask?: boolean
  /** The image the child runs; absent, it keeps its parent's. */
  readonly image?: ImageRecord
  readonly dropCloexec?: boolean
  readonly actions?: readonly StageFileAction[]
  readonly preopens?: readonly StagePreopenSpec[]
  /** When set, clone ONLY these parent kernel fds at their original numbers (exact staging). */
  readonly sourceFds?: readonly number[]
  /** `sourceFds` are fds to keep: any kind, and one the parent does not hold is skipped. */
  readonly heldFds?: boolean
  /**
   * The parent fds the child keeps by slot: each held pipe end among them gets the child's own ring
   * reference (`inheritHolds`). Absent, exact staging's `sourceFds`, and otherwise none: an end the
   * child's bindings carry by ring transfer replaces its slot, so it needs no reference.
   */
  readonly endpointFds?: readonly number[]
  /** Initial staged guest-fd table for `/dev/fd/N` and `/dev/std*` open-action resolution. */
  readonly guestFds?: readonly StageGuestFdSpec[]
  /** The root has a machine ID, so it serves `/etc/machine-id` (core/synthetic-files.ts). */
  readonly hasMachineId?: boolean
  /** Whether to reconstruct and return `stagedCwd` (defaults to `true`; omit when unused). */
  readonly includeCwd?: boolean
  readonly expectedGrants?: readonly StageExpectedGrant[]
  /** Authoritative full-fork snapshot: clone committed table synchronously and return every slot. */
  readonly forkSnapshot?: boolean
  /**
   * With `forkSnapshot`: the copy is for a spawned program. The spawner plans the child's table from
   * the returned slots and continues with `fromSnapshot`.
   */
  readonly spawnSnapshot?: boolean
  /** The child is the copy `spawnSnapshot` took, which no other thread can change. It keeps `sourceFds`. */
  readonly fromSnapshot?: boolean
  readonly port: number
}

export interface StageContextResult {
  readonly childContextKey: ContextKey
  readonly preopenFds: readonly number[]
  readonly vfsEntries: readonly StageVfsEntry[]
  /** Authoritative committed descriptor snapshot returned when `forkSnapshot` is set. */
  readonly forkSlots?: readonly StageForkSlot[]
  /** Canonical post-action child working directory, omitted when unlinked/unreconstructible. */
  readonly stagedCwd?: string
}

export async function joinReleases(releases: readonly Promise<void>[]): Promise<void> {
  const settled = await Promise.allSettled(releases)
  const failed = settled.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}

/** Spawn reports the operation's errno. A fork cannot report a recoverable error
 * without proof of rollback. Failed retirements stay joinable by context key. */
export async function rejectStage(
  error: unknown,
  cleanup: Promise<void>,
  fork: boolean,
): Promise<never> {
  try {
    await cleanup
  } catch (failure) {
    if (fork) throw failure
  }
  throw error
}

/** Only a new task keeping its whole table and close-on-exec flags continues the same image. */
export function isPrivateForkStage(req: StageContextRequest): boolean {
  return (
    req.dropCloexec === false &&
    !req.sameTask &&
    req.task !== undefined &&
    req.image === undefined &&
    !req.actions?.length &&
    !req.preopens?.length &&
    req.sourceFds === undefined &&
    req.endpointFds === undefined
  )
}

function isValidForkSnapshotRequest(req: StageContextRequest): boolean {
  return (
    isPrivateForkStage(req) &&
    !req.heldFds &&
    req.guestFds === undefined &&
    !req.expectedGrants?.length
  )
}

/** The fds whose held pipe ends a staged child keeps by slot (`StageContextRequest.endpointFds`). */
export function stagedEndpointFds(req: StageContextRequest): readonly number[] {
  if (req.endpointFds !== undefined) return req.endpointFds
  if (req.heldFds || req.sourceFds === undefined) return []
  return req.sourceFds
}

/** The staged child's first descriptor table: the selected parent fds, or all of them for a fork. */
export function cloneStageFds(
  parentFds: ProcessFdTable,
  req: StageContextRequest,
  lockOwnerPid: number,
  keepReservations: boolean,
): ProcessFdTable {
  const options = { lockOwnerPid, keepReservations }
  if (req.sourceFds === undefined) return parentFds.cloneForFork(options)
  if (req.heldFds) return parentFds.cloneHeld(req.sourceFds, options)
  return parentFds.cloneSelectedExact(req.sourceFds, options)
}

export interface ForkSnapshotHost {
  requireParent(contextKey: ContextKey): FsContext
  assertUnusedAndAvailable(contextKey: ContextKey): void
  lockOwnerFor(contextKey: ContextKey, task: TaskBinding | undefined): number
  cloneCwd(cwdRef: RetainedDirRef | undefined): RetainedDirRef | undefined
  releaseCwd(cwdRef: RetainedDirRef | undefined): Promise<void>
  createStagedFork(
    req: StageContextRequest,
    parent: FsContext,
    childFds: ProcessFdTable,
    childCwd: RetainedDirRef | undefined,
  ): FsContext
  inheritHolds(parent: FsContext, staged: FsContext): Promise<void>
  readTtyFlags?(staged: FsContext): Promise<ReadonlyMap<bigint, number> | undefined>
  reconstructCwd(staged: FsContext): Promise<string | undefined>
  retireContext(contextKey: ContextKey): Promise<void>
}

/**
 * Authoritative full-fork snapshot: synchronously clone the committed descriptor table,
 * credentials, cwd, and root before any await, pin and inherit held pipe ends once per OFD,
 * and return every cloned slot so the owner builds child bindings directly from the cut.
 */
export async function runStageForkSnapshot(
  host: ForkSnapshotHost,
  req: StageContextRequest,
): Promise<StageContextResult> {
  if (!isValidForkSnapshotRequest(req)) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid fork snapshot stage request")
  }
  const parent = host.requireParent(req.parentContextKey)
  host.assertUnusedAndAvailable(req.childContextKey)
  const fork = !req.spawnSnapshot
  const childFds = parent.fds.cloneForFork({
    lockOwnerPid: host.lockOwnerFor(req.childContextKey, req.task),
    keepReservations: fork,
  })
  childFds.setStaged(true)
  childFds.pinForkTerminals()
  let childCwd: RetainedDirRef | undefined
  let staged: FsContext
  try {
    childCwd = host.cloneCwd(parent.cwdRef)
    staged = host.createStagedFork(req, parent, childFds, childCwd)
    if (fork) staged.semaphores = parent.semaphores?.clone()
    staged.pendingPort = req.port
  } catch (err) {
    const cleanup = joinReleases([host.releaseCwd(childCwd), childFds.retireContext()])
    return rejectStage(err, cleanup, fork)
  }
  await host.inheritHolds(parent, staged)
  try {
    const ttyFlags = await host.readTtyFlags?.(staged)
    const forkSlots = collectForkSnapshotEntries(staged.fds, ttyFlags)
    const stagedCwd = req.includeCwd === false ? undefined : await host.reconstructCwd(staged)
    if (!staged.alive) {
      throw new VfsErrnoError(
        Errno.ESRCH,
        `Staged process ${staged.contextKey} retired during staging`,
      )
    }
    if (fork) staged.fds.setStaged(false)
    return {
      childContextKey: staged.contextKey,
      preopenFds: [],
      vfsEntries: [],
      forkSlots,
      ...(stagedCwd === undefined ? {} : { stagedCwd }),
    }
  } catch (err) {
    return rejectStage(err, host.retireContext(staged.contextKey), fork)
  }
}
