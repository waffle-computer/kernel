import { Errno, VfsErrnoError } from "../errno.js"
import type { RootedPublishContext } from "../rooted.js"
import {
  DriverKind,
  type CommitReceipt,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
} from "../types.js"
import { BusyPublication, type PublicationTurn } from "./publication.js"

const DEFAULT_COMPLETE_FILE_MODE = 0o644

export const CompleteFilePublishKind = {
  REPLACE_FILE: "replace-file",
  REPLACE_CONTENT: "replace-content",
} as const

type CompleteFilePublishKindValue =
  (typeof CompleteFilePublishKind)[keyof typeof CompleteFilePublishKind]

interface CompleteFileStageMeta {
  readonly mode?: number
  readonly uid?: number
  readonly gid?: number
}

interface StagedCommitResult {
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

interface DirectCommitResult {
  readonly mutationSeq: bigint
  readonly inode: InodeRecord
  readonly entryVersion: EntryVersion
}

interface StagedCompleteFileDriver<TStage> extends FilesystemDriver {
  readonly kind: typeof DriverKind.DISKFS
  openFileStage(options?: CompleteFileStageMeta): Promise<TStage>
  appendFileStage(stage: TStage, chunk: Uint8Array): Promise<void>
  abortFileStage(stage: TStage): Promise<void>
  commitFileStage(
    stage: TStage,
    parentIno: InodeId,
    name: Uint8Array,
    options?: {
      readonly exclusive?: boolean
      readonly expectEntry?: EntryVersion
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
      readonly sealed?: boolean
      readonly opId?: string
      readonly linkChainTag?: string
      readonly turn?: PublicationTurn
      readonly durable?: boolean
      readonly waitAtPressure?: boolean
    },
  ): Promise<StagedCommitResult>
  replaceContentFromStage(
    stage: TStage,
    parentIno: InodeId,
    name: Uint8Array,
    options: {
      readonly expectEntry?: EntryVersion
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
      readonly opId?: string
      readonly linkChainTag?: string
      readonly turn?: PublicationTurn
      readonly durable?: boolean
      readonly waitAtPressure?: boolean
    },
  ): Promise<StagedCommitResult>
}

interface DirectCompleteFileDriver extends FilesystemDriver {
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
  ): DirectCommitResult
  replaceFileContent(
    parentIno: InodeId,
    name: Uint8Array,
    bytes: Uint8Array,
    options: {
      readonly expectEntry?: EntryVersion
      readonly ifSize?: bigint
      readonly ifSingleLink?: boolean
    },
  ): DirectCommitResult
}

type CompleteFileDriver<TStage> = StagedCompleteFileDriver<TStage> | DirectCompleteFileDriver

interface CompleteFilePublishPlan {
  readonly kind: CompleteFilePublishKindValue
  readonly exclusive?: boolean
  readonly expectEntry?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly sealed?: boolean
  readonly opId?: string
  readonly linkChainTag?: string
  readonly mode?: number
  readonly uid?: number
  readonly gid?: number
}

interface CompleteFilePublished {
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

interface CompleteFilePublishRequest<T, TStage> {
  readonly driver: CompleteFileDriver<TStage>
  readonly bytes: Uint8Array
  readonly durable: boolean
  readonly stageMeta?: CompleteFileStageMeta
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

/**
 * Canonical complete-file publication lifecycle across DiskFS (staged) and TmpFS (direct).
 *
 * DiskFS opens and appends the stage outside `enterPublish`, commits or replaces strictly inside
 * the revalidated turn, and aborts the stage on failure while preserving the primary error even
 * when cleanup fails. TmpFS publishes the owned bytes directly inside the revalidated turn. Every
 * turn rechecks `ctx.driver === driver` (`EXDEV`).
 */
export function runCompleteFilePublish<T, TStage = never>(
  request: CompleteFilePublishRequest<T, TStage>,
): Promise<T> {
  if (request.driver.kind === DriverKind.DISKFS) {
    return runDiskfsCompletePublish(request, request.driver)
  }
  return runTmpfsCompletePublish(request, request.driver)
}

async function runDiskfsCompletePublish<T, TStage>(
  request: CompleteFilePublishRequest<T, TStage>,
  driver: StagedCompleteFileDriver<TStage>,
): Promise<T> {
  const stage = await driver.openFileStage(request.stageMeta)
  try {
    if (request.bytes.byteLength > 0) await driver.appendFileStage(stage, request.bytes)
    return await request.enterPublish(async (ctx) => {
      assertSameDriver(ctx, driver)
      const plan = await request.prepare(ctx)
      const committed = await commitDiskfsStage(
        driver,
        stage,
        ctx,
        plan,
        request.durable,
        request.mapCommitError,
      )
      return await request.onPublished(
        ctx,
        normalizeDiskfsResult(plan.kind, request.durable, committed),
      )
    })
  } catch (error) {
    await driver.abortFileStage(stage).catch(() => {})
    throw error
  }
}

async function runTmpfsCompletePublish<T, TStage>(
  request: CompleteFilePublishRequest<T, TStage>,
  driver: DirectCompleteFileDriver,
): Promise<T> {
  if (request.durable) {
    throw new VfsErrnoError(Errno.ENOTSUP, "A tmpfs mount cannot commit durably")
  }
  return request.enterPublish(async (ctx) => {
    assertSameDriver(ctx, driver)
    const plan = await request.prepare(ctx)
    const published = commitTmpfsComplete(
      driver,
      ctx,
      request.bytes,
      plan,
      request.stageMeta,
      request.mapCommitError,
    )
    return await request.onPublished(ctx, published)
  })
}

function assertSameDriver(ctx: RootedPublishContext, driver: FilesystemDriver): void {
  if (ctx.driver !== driver) throw new VfsErrnoError(Errno.EXDEV, "Mount changed")
}

async function commitDiskfsStage<TStage>(
  driver: StagedCompleteFileDriver<TStage>,
  stage: TStage,
  ctx: RootedPublishContext,
  plan: CompleteFilePublishPlan,
  durable: boolean,
  mapCommitError?: (error: unknown) => never,
): Promise<StagedCommitResult> {
  const shared = {
    expectEntry: plan.expectEntry,
    ifSize: plan.ifSize,
    ifSingleLink: plan.ifSingleLink,
    opId: plan.opId,
    linkChainTag: plan.linkChainTag,
    turn: ctx.turn,
    durable,
    waitAtPressure: ctx.hasWritePressure(),
  }
  try {
    if (plan.kind === CompleteFilePublishKind.REPLACE_CONTENT) {
      return await driver.replaceContentFromStage(stage, ctx.parent.ino, ctx.leaf, shared)
    }
    return await driver.commitFileStage(stage, ctx.parent.ino, ctx.leaf, {
      ...shared,
      exclusive: plan.exclusive,
      sealed: plan.sealed,
    })
  } catch (error) {
    if (error instanceof BusyPublication || !mapCommitError) throw error
    return mapCommitError(error)
  }
}

function commitTmpfsComplete(
  driver: DirectCompleteFileDriver,
  ctx: RootedPublishContext,
  bytes: Uint8Array,
  plan: CompleteFilePublishPlan,
  stageMeta: CompleteFileStageMeta | undefined,
  mapCommitError?: (error: unknown) => never,
): CompleteFilePublished {
  const shared = {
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
            mode: plan.mode ?? stageMeta?.mode ?? DEFAULT_COMPLETE_FILE_MODE,
            uid: plan.uid ?? stageMeta?.uid,
            gid: plan.gid ?? stageMeta?.gid,
            exclusive: plan.exclusive,
            sealed: plan.sealed,
          })
    return {
      kind: plan.kind,
      durable: false,
      targetIno: published.inode.ino,
      mutationSeq: published.mutationSeq,
      entryVersion: published.entryVersion,
    }
  } catch (error) {
    if (error instanceof BusyPublication || !mapCommitError) throw error
    return mapCommitError(error)
  }
}

function normalizeDiskfsResult(
  kind: CompleteFilePublishKindValue,
  durable: boolean,
  committed: StagedCommitResult,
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
