import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import type { RootedPublishContext } from "../rooted.js"
import {
  BLOCK_SIZE,
  DriverKind,
  type CommitReceipt,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
} from "../types.js"
import { BusyPublication, type PublicationTurn } from "./publication.js"

const DEFAULT_COMPLETE_FILE_MODE = 0o644
/** Full 4 KiB blocks accumulated in a DiskFS FileStage before spilling pending blocks to disk. */
export const STAGE_FLUSH_THRESHOLD_BLOCKS = 64
/** Strict upper bound (bytes) for direct DiskFS complete-file writes that skip staging records. */
export const COMPLETE_FILE_DIRECT_MAX_BYTES = STAGE_FLUSH_THRESHOLD_BLOCKS * BLOCK_SIZE

export const CompleteFilePublishKind = Object.freeze({
  REPLACE_FILE: "replace-file",
  REPLACE_CONTENT: "replace-content",
} as const)

type CompleteFilePublishKindValue =
  (typeof CompleteFilePublishKind)[keyof typeof CompleteFilePublishKind]

interface CompleteFileStageMeta {
  readonly mode?: number
  readonly uid?: number
  readonly gid?: number
}

interface DiskfsCommitResult {
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly entryVersion: EntryVersion
  readonly receipt: CommitReceipt
  readonly replayed?: boolean
  readonly replayedDurable?: boolean
  readonly replayedCommit?: bigint
  readonly writeWatermark?: Promise<CommitReceipt>
  readonly unfrozenBlocks?: number
}

interface TmpfsCommitResult {
  readonly mutationSeq: bigint
  readonly inode: InodeRecord
  readonly entryVersion: EntryVersion
}

interface DiskfsSharedCommitOptions {
  readonly expectEntry?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly preconditionsVerified?: boolean
  readonly opId?: string
  readonly linkChainTag?: string
  readonly turn?: PublicationTurn
  readonly durable?: boolean
  readonly waitAtPressure?: boolean
}

interface DiskfsCompleteFileDriver<TStage> extends FilesystemDriver {
  readonly kind: typeof DriverKind.DISKFS
  openFileStage(options?: CompleteFileStageMeta): Promise<TStage>
  appendFileStage(stage: TStage, chunk: Uint8Array): Promise<void>
  abortFileStage(stage: TStage): Promise<void>
  commitFileStage(
    stage: TStage,
    parentIno: InodeId,
    name: Uint8Array,
    options?: DiskfsSharedCommitOptions & {
      readonly exclusive?: boolean
      readonly sealed?: boolean
    },
  ): Promise<DiskfsCommitResult>
  commitCompleteFile(
    bytes: Uint8Array,
    parentIno: InodeId,
    name: Uint8Array,
    options?: DiskfsSharedCommitOptions &
      CompleteFileStageMeta & {
        readonly exclusive?: boolean
        readonly sealed?: boolean
      },
  ): Promise<DiskfsCommitResult>
  replaceContentFromStage(
    stage: TStage,
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsSharedCommitOptions,
  ): Promise<DiskfsCommitResult>
  replaceContentComplete(
    bytes: Uint8Array,
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsSharedCommitOptions,
  ): Promise<DiskfsCommitResult>
}

interface TmpfsCompleteFileDriver extends FilesystemDriver {
  readonly kind: typeof DriverKind.TMPFS
  publishStagedFile(
    parentIno: InodeId,
    name: Uint8Array,
    bytes: Uint8Array,
    options: {
      readonly mode: number
      readonly uid?: number
      readonly gid?: number
      readonly exclusive?: boolean
      readonly expectEntry?: EntryVersion
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
      readonly sealed?: boolean
    },
  ): TmpfsCommitResult
  replaceFileContent(
    parentIno: InodeId,
    name: Uint8Array,
    bytes: Uint8Array,
    options: {
      readonly expectEntry?: EntryVersion
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
    },
  ): TmpfsCommitResult
}

type CompleteFileDriver<TStage> = DiskfsCompleteFileDriver<TStage> | TmpfsCompleteFileDriver

interface CompleteFilePublishPlan {
  readonly kind: CompleteFilePublishKindValue
  readonly exclusive?: boolean
  readonly expectEntry?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly preconditionsVerified?: boolean
  readonly sealed?: boolean
  readonly opId?: string
  readonly linkChainTag?: string
}

export interface CompleteFilePublished {
  readonly kind: CompleteFilePublishKindValue
  readonly durable: boolean
  readonly targetIno: InodeId
  readonly mutationSeq: bigint
  readonly entryVersion: EntryVersion
  readonly receipt?: CommitReceipt
  readonly replayed?: boolean
  readonly replayedDurable?: boolean
  readonly replayedCommit?: bigint
  readonly writeWatermark?: Promise<CommitReceipt>
  readonly unfrozenBlocks?: number
}

interface TrailingSlashRejection {
  readonly errno: ErrnoCode
  readonly message: string
}

interface CompleteFilePublishRequest<T, TStage> {
  readonly driver: CompleteFileDriver<TStage>
  readonly bytes: Uint8Array
  readonly durable: boolean
  /** Single source of truth for creation mode/uid/gid across DiskFS direct, DiskFS staged, and TmpFS. */
  readonly stageMeta?: CompleteFileStageMeta
  readonly rejectTrailingSlash?: TrailingSlashRejection
  readonly enterPublish: <R>(run: (ctx: RootedPublishContext) => Promise<R>) => Promise<R>
  readonly prepare: (
    ctx: RootedPublishContext,
  ) => Promise<CompleteFilePublishPlan> | CompleteFilePublishPlan
  readonly onPublished: (
    ctx: RootedPublishContext,
    published: CompleteFilePublished,
  ) => Promise<T> | T
  readonly mapCommitError?: (error: unknown) => never
}

/** Copy a SharedArrayBuffer-backed view once so concurrent writers cannot mutate it mid-publish. */
export function snapshotSharedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) return bytes as Uint8Array<ArrayBuffer>
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

/**
 * Canonical complete-file publication lifecycle across DiskFS and TmpFS.
 *
 * DiskFS files strictly under `COMPLETE_FILE_DIRECT_MAX_BYTES` (`< 256 KiB`) publish in a single
 * savepoint inside `enterPublish` with zero `roots.stages` records. DiskFS files `>= 256 KiB`
 * stream through `openFileStage` + `appendFileStage` outside `enterPublish`, commit strictly
 * inside the revalidated turn, and abort the stage on failure while preserving the primary error.
 * TmpFS publishes the owned bytes directly inside the revalidated turn.
 */
export function runCompleteFilePublish<T, TStage = never>(
  request: CompleteFilePublishRequest<T, TStage>,
): Promise<T> {
  const bytes = snapshotSharedBytes(request.bytes)
  const owned = bytes === request.bytes ? request : { ...request, bytes }
  if (owned.driver.kind === DriverKind.DISKFS) {
    if (owned.bytes.byteLength < COMPLETE_FILE_DIRECT_MAX_BYTES) {
      return runDiskfsDirectPublish(owned, owned.driver)
    }
    return runDiskfsStagedPublish(owned, owned.driver)
  }
  return runTmpfsCompletePublish(owned, owned.driver)
}

function enterPublishTurn<T, TStage>(
  request: CompleteFilePublishRequest<T, TStage>,
  driver: FilesystemDriver,
  commit: (
    ctx: RootedPublishContext,
    plan: CompleteFilePublishPlan,
  ) => Promise<CompleteFilePublished> | CompleteFilePublished,
): Promise<T> {
  return request.enterPublish(async (ctx) => {
    if (ctx.trailingSlash && request.rejectTrailingSlash) {
      throw new VfsErrnoError(
        request.rejectTrailingSlash.errno,
        request.rejectTrailingSlash.message,
      )
    }
    if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed")
    const plan = await request.prepare(ctx)
    const published = await commit(ctx, plan)
    return await request.onPublished(ctx, published)
  })
}

function runDiskfsDirectPublish<T, TStage>(
  request: CompleteFilePublishRequest<T, TStage>,
  driver: DiskfsCompleteFileDriver<TStage>,
): Promise<T> {
  return enterPublishTurn(request, driver, async (ctx, plan) => {
    const committed = await commitDiskfsDirect(
      driver,
      request.bytes,
      ctx,
      plan,
      request.stageMeta,
      request.durable,
      request.mapCommitError,
    )
    return normalizeDiskfsResult(plan.kind, request.durable, committed)
  })
}

async function runDiskfsStagedPublish<T, TStage>(
  request: CompleteFilePublishRequest<T, TStage>,
  driver: DiskfsCompleteFileDriver<TStage>,
): Promise<T> {
  const stage = await driver.openFileStage(request.stageMeta)
  try {
    if (request.bytes.byteLength > 0) await driver.appendFileStage(stage, request.bytes)
    return await enterPublishTurn(request, driver, async (ctx, plan) => {
      const committed = await commitDiskfsStage(
        driver,
        stage,
        ctx,
        plan,
        request.durable,
        request.mapCommitError,
      )
      return normalizeDiskfsResult(plan.kind, request.durable, committed)
    })
  } catch (error) {
    await driver.abortFileStage(stage).catch(() => {})
    throw error
  }
}

async function runTmpfsCompletePublish<T, TStage>(
  request: CompleteFilePublishRequest<T, TStage>,
  driver: TmpfsCompleteFileDriver,
): Promise<T> {
  if (request.durable) {
    throw new VfsErrnoError(Errno.ENOTSUP, "A tmpfs mount cannot commit durably")
  }
  return enterPublishTurn(request, driver, (ctx, plan) =>
    commitTmpfsComplete(
      driver,
      ctx,
      request.bytes,
      plan,
      request.stageMeta,
      request.mapCommitError,
    ),
  )
}

function diskfsSharedOptions(
  ctx: RootedPublishContext,
  plan: CompleteFilePublishPlan,
  durable: boolean,
): DiskfsSharedCommitOptions {
  return {
    expectEntry: plan.expectEntry,
    ifSize: plan.ifSize,
    ifSingleLink: plan.ifSingleLink,
    ...(plan.preconditionsVerified ? { preconditionsVerified: true } : {}),
    opId: plan.opId,
    linkChainTag: plan.linkChainTag,
    turn: ctx.turn,
    durable,
    waitAtPressure: ctx.hasWritePressure(),
  }
}

async function runDiskfsCommit(
  attempt: () => Promise<DiskfsCommitResult>,
  mapCommitError?: (error: unknown) => never,
): Promise<DiskfsCommitResult> {
  try {
    return await attempt()
  } catch (error) {
    if (error instanceof BusyPublication || !mapCommitError) throw error
    return mapCommitError(error)
  }
}

function commitDiskfsDirect<TStage>(
  driver: DiskfsCompleteFileDriver<TStage>,
  bytes: Uint8Array,
  ctx: RootedPublishContext,
  plan: CompleteFilePublishPlan,
  stageMeta: CompleteFileStageMeta | undefined,
  durable: boolean,
  mapCommitError?: (error: unknown) => never,
): Promise<DiskfsCommitResult> {
  const shared = diskfsSharedOptions(ctx, plan, durable)
  return runDiskfsCommit(() => {
    if (plan.kind === CompleteFilePublishKind.REPLACE_CONTENT) {
      return driver.replaceContentComplete(bytes, ctx.parent.ino, ctx.leaf, shared)
    }
    return driver.commitCompleteFile(bytes, ctx.parent.ino, ctx.leaf, {
      ...shared,
      mode: stageMeta?.mode,
      uid: stageMeta?.uid,
      gid: stageMeta?.gid,
      exclusive: plan.exclusive,
      sealed: plan.sealed,
    })
  }, mapCommitError)
}

function commitDiskfsStage<TStage>(
  driver: DiskfsCompleteFileDriver<TStage>,
  stage: TStage,
  ctx: RootedPublishContext,
  plan: CompleteFilePublishPlan,
  durable: boolean,
  mapCommitError?: (error: unknown) => never,
): Promise<DiskfsCommitResult> {
  const shared = diskfsSharedOptions(ctx, plan, durable)
  return runDiskfsCommit(() => {
    if (plan.kind === CompleteFilePublishKind.REPLACE_CONTENT) {
      return driver.replaceContentFromStage(stage, ctx.parent.ino, ctx.leaf, shared)
    }
    return driver.commitFileStage(stage, ctx.parent.ino, ctx.leaf, {
      ...shared,
      exclusive: plan.exclusive,
      sealed: plan.sealed,
    })
  }, mapCommitError)
}

function commitTmpfsComplete(
  driver: TmpfsCompleteFileDriver,
  ctx: RootedPublishContext,
  bytes: Uint8Array,
  plan: CompleteFilePublishPlan,
  stageMeta: CompleteFileStageMeta | undefined,
  mapCommitError?: (error: unknown) => never,
): CompleteFilePublished {
  const shared = plan.preconditionsVerified
    ? {}
    : {
        expectEntry: plan.expectEntry,
        ifSize: plan.ifSize,
        ifSingleLink: plan.ifSingleLink,
      }
  try {
    const published =
      plan.kind === CompleteFilePublishKind.REPLACE_CONTENT
        ? driver.replaceFileContent(ctx.parent.ino, ctx.leaf, bytes, shared)
        : driver.publishStagedFile(ctx.parent.ino, ctx.leaf, bytes, {
            ...shared,
            mode: stageMeta?.mode ?? DEFAULT_COMPLETE_FILE_MODE,
            uid: stageMeta?.uid,
            gid: stageMeta?.gid,
            exclusive: plan.exclusive,
            sealed: plan.sealed,
          })
    const entryVersion = plan.linkChainTag
      ? { ...published.entryVersion, entry: `${published.entryVersion.entry}${plan.linkChainTag}` }
      : published.entryVersion
    return {
      kind: plan.kind,
      durable: false,
      targetIno: published.inode.ino,
      mutationSeq: published.mutationSeq,
      entryVersion,
    }
  } catch (error) {
    if (error instanceof BusyPublication || !mapCommitError) throw error
    return mapCommitError(error)
  }
}

function normalizeDiskfsResult(
  kind: CompleteFilePublishKindValue,
  durable: boolean,
  committed: DiskfsCommitResult,
): CompleteFilePublished {
  return {
    kind,
    durable,
    targetIno: committed.targetIno,
    mutationSeq: committed.mutationSeq,
    entryVersion: committed.entryVersion,
    receipt: committed.receipt,
    replayed: committed.replayed,
    replayedDurable: committed.replayedDurable,
    replayedCommit: committed.replayedCommit,
    writeWatermark: committed.writeWatermark,
    unfrozenBlocks: committed.unfrozenBlocks,
  }
}
