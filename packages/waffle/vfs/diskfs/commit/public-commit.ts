import { Errno, isVfsErrnoError, VfsErrnoError } from "../../errno.js"
import { BusyPublication, runPublication, type PublicationTurn } from "../../shared/publication.js"
import type { CommitReceipt, VolumeId } from "../../types.js"
import type { DiskfsPublicOpResult } from "../public-ops.js"
import type { FileStageHandle } from "../stages.js"
import {
  awaitEpochOutcome,
  type CommitBarrier,
  type DiskfsSyncHost,
  type Epoch,
} from "./commit-root.js"
import type { FailedCommit } from "./failed-commit.js"
import { shouldWaitForPublicPressure } from "./write-pressure.js"

export interface DiskfsPublishOptions {
  readonly durable?: boolean
  readonly turn?: PublicationTurn
  readonly opId?: string
  readonly waitAtPressure?: boolean
}

export type DiskfsPublishMutation = Pick<
  DiskfsPublicOpResult,
  "mutationSeq" | "replayed" | "replayedDurable" | "replayedCommit"
>

export type PublishedDiskfsOp<T> = T & {
  readonly receipt: CommitReceipt
  readonly writeWatermark?: Promise<CommitReceipt>
  readonly unfrozenBlocks?: number
}

export interface DiskfsPublicCommitHost {
  readonly volumeId: VolumeId
  readonly activeStages: Map<bigint, FileStageHandle>
  readonly barrier: () => CommitBarrier | undefined
  readonly working: () => Epoch
  readonly dirty: () => boolean
  readonly unfrozenBlocks: () => number
  readonly commitFailure: () => FailedCommit | undefined
  readonly commitSequence: () => bigint
  readonly diskFaulted: () => boolean
  readonly volumeFaulted: () => boolean
  readonly faultRollbackPending: () => boolean
  readonly roomOwed: () => boolean
  assertAdmissible(): void
  assertWritable(): void
  syncDiskFault(): void
  runOperation<T>(operation: () => Promise<T>): Promise<T>
  syncHost(): DiskfsSyncHost
  settleBarrier(): Promise<void>
  hasPendingReceipt(opId: string): Promise<boolean>
  admitGrowth(failure: FailedCommit): Promise<void>
  dropUnreachableBlocks(failure: FailedCommit): Promise<number>
  noteDiscardedStage(discardedBlocks: number): Promise<void>
  withOpRollback<T>(fn: () => Promise<T>, beforeCommit?: () => void): Promise<T>
  freezeWithRoom(): Promise<CommitBarrier>
  settleRoom(): Promise<void>
  settleFault(): Promise<void>
}

/** Deterministically detach an in-memory stage handle from live tracking. */
function releaseStageHandle(
  activeStages: Map<bigint, FileStageHandle>,
  stage: FileStageHandle,
): void {
  stage.tailUsed = 0
  stage.closed = true
  activeStages.delete(stage.stageId)
}

/**
 * Unified terminal stage abort: deletes the stage record inside a savepoint, always releases the
 * in-memory handle in `finally` even on recoverable cleanup failure (preserving persisted counts
 * for mount recovery), and charges discarded-stage reclamation only after the savepoint succeeds.
 */
export async function abortDiskfsFileStage(
  host: DiskfsPublicCommitHost,
  stage: FileStageHandle,
  deleteRecord: () => Promise<void>,
): Promise<void> {
  if (stage.closed) return
  try {
    host.assertAdmissible()
    await host.runOperation(() => abortStageOnChain(host, stage, deleteRecord))
  } catch (error) {
    releaseStageHandle(host.activeStages, stage)
    throw error
  }
}

async function abortStageOnChain(
  host: DiskfsPublicCommitHost,
  stage: FileStageHandle,
  deleteRecord: () => Promise<void>,
): Promise<void> {
  if (stage.closed || !host.activeStages.has(stage.stageId)) return
  host.assertWritable()
  const discardedBlocks = stage.dirtyBlocksSinceFlush + 1
  try {
    await host.withOpRollback(deleteRecord, () => host.assertWritable())
  } catch (error) {
    await host.settleFault()
    throw error
  } finally {
    releaseStageHandle(host.activeStages, stage)
  }
  await host.noteDiscardedStage(discardedBlocks)
}

/** A direct call owns its wait. A rooted call leaves it to the enclosing namespace turn. */
export function runDiskfsPublicOp<T extends DiskfsPublishMutation>(
  host: DiskfsPublicCommitHost,
  options: DiskfsPublishOptions,
  op: () => Promise<T>,
  stage?: FileStageHandle,
): Promise<PublishedDiskfsOp<T>> {
  const apply = async (turn: PublicationTurn) => {
    host.assertAdmissible()
    return host.runOperation(async () => {
      const durable = options.durable !== false
      try {
        await admitPublication(host, turn, durable, options, stage)
        return await applyPublicOp(host, turn, durable, op, stage)
      } catch (error) {
        if (!(error instanceof BusyPublication)) {
          await host.settleFault()
          if (
            !durable &&
            host.volumeFaulted() &&
            !(isVfsErrnoError(error) && error.errno === Errno.EIO)
          ) {
            host.assertWritable()
          }
        }
        throw error
      }
    })
  }
  return options.turn ? apply(options.turn) : runPublication(apply)
}

async function needsBarrierSettlement(
  host: DiskfsPublicCommitHost,
  durable: boolean,
  options: DiskfsPublishOptions,
): Promise<boolean> {
  if (durable) return true
  if (shouldWaitForPublicPressure(Boolean(options.waitAtPressure), host.unfrozenBlocks())) {
    return true
  }
  if (options.opId === undefined) return false
  return host.hasPendingReceipt(options.opId)
}

/** Synchronous fast path when healthy; settles any pending fault rollback before checking writability. */
function checkAdmittedWritable(host: DiskfsPublicCommitHost): Promise<void> | undefined {
  host.syncDiskFault()
  if (host.faultRollbackPending()) {
    return host.settleFault().then(() => host.assertWritable())
  }
  host.assertWritable()
  return undefined
}

/** On the chain, before opening a savepoint or asking for space. */
async function admitPublication(
  host: DiskfsPublicCommitHost,
  turn: PublicationTurn,
  durable: boolean,
  options: DiskfsPublishOptions,
  stage?: FileStageHandle,
): Promise<void> {
  const earlier = host.barrier()
  if (earlier && (await needsBarrierSettlement(host, durable, options))) {
    if (turn.mayYield) {
      throw new BusyPublication(() => awaitEpochOutcome(host.syncHost(), earlier.epoch.outcome))
    }
    await host.settleBarrier()
  }
  const wait = checkAdmittedWritable(host)
  if (wait) await wait
  const failure = host.commitFailure()
  if (failure && !durable) {
    await host.admitGrowth(failure)
    const afterGrowth = checkAdmittedWritable(host)
    if (afterGrowth) await afterGrowth
  }
  if (stage && (stage.closed || !host.activeStages.has(stage.stageId))) {
    throw new VfsErrnoError(Errno.EBADF, "FileStage is closed")
  }
}

/**
 * Freeze under the operation's savepoint. A refusal leaves the earlier dirty work and the
 * stage intact. After freeze the change is visible and the stage can never be used again.
 */
async function applyPublicOp<T extends DiskfsPublishMutation>(
  host: DiskfsPublicCommitHost,
  turn: PublicationTurn,
  durable: boolean,
  op: () => Promise<T>,
  stage?: FileStageHandle,
): Promise<PublishedDiskfsOp<T>> {
  let barrier: CommitBarrier | undefined
  const failure = host.commitFailure()
  if (failure) await host.dropUnreachableBlocks(failure)
  const wait = checkAdmittedWritable(host)
  if (wait) await wait
  const beforeCommit = durable ? undefined : () => host.assertWritable()
  const result = await host.withOpRollback(async () => {
    const applied = await op()
    if (durable && !applied.replayedDurable) barrier = await host.freezeWithRoom()
    return applied
  }, beforeCommit)
  if (stage) {
    const discardedBlocks = stage.dirtyBlocksSinceFlush + 1
    releaseStageHandle(host.activeStages, stage)
    if (result.replayed && !barrier) await host.noteDiscardedStage(discardedBlocks)
  }
  if (barrier) {
    const { outcome } = barrier.epoch
    turn.complete = () => awaitEpochOutcome(host.syncHost(), outcome)
    if (host.roomOwed()) await settlePublicationLoan(host, barrier)
  }
  // A replay can commit later writes too. Only the watch watermark covers that whole prefix.
  const receipt =
    barrier && !result.replayed
      ? barrier.receipt
      : {
          kind: "durable" as const,
          volume: host.volumeId,
          commit: result.replayedCommit ?? host.commitSequence(),
          throughMutation: result.mutationSeq,
        }
  const pressure =
    !durable && !result.replayed && host.dirty()
      ? { writeWatermark: host.working().outcome, unfrozenBlocks: host.unfrozenBlocks() }
      : {}
  return { ...result, receipt, ...pressure }
}

/** Repay before the next mutation. A disk fault here cannot revoke the root that just landed. */
async function settlePublicationLoan(
  host: DiskfsPublicCommitHost,
  barrier: CommitBarrier,
): Promise<void> {
  await barrier.epoch.outcome
  try {
    await host.settleRoom()
  } catch (error) {
    if (!host.diskFaulted()) throw error
    await host.settleFault()
  }
}
