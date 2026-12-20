import { Errno, VfsErrnoError } from "../../errno.js"
import { BusyPublication, runPublication, type PublicationTurn } from "../../shared/publication.js"
import type { CommitReceipt, VolumeId } from "../../types.js"
import type { DiskfsPublicOpResult } from "../public-ops.js"
import type { FileStageHandle } from "../stages.js"
import { awaitEpochOutcome, type CommitBarrier, type DiskfsSyncHost } from "./commit-root.js"
import type { FailedCommit } from "./failed-commit.js"

export interface DiskfsPublishOptions {
  readonly durable?: boolean
  readonly turn?: PublicationTurn
}

export type DiskfsPublishMutation = Pick<
  DiskfsPublicOpResult,
  "mutationSeq" | "replayed" | "replayedDurable" | "replayedCommit"
>

export type PublishedDiskfsOp<T> = T & { readonly receipt: CommitReceipt }

export interface DiskfsPublicCommitHost {
  readonly volumeId: VolumeId
  readonly activeStages: Map<bigint, FileStageHandle>
  readonly barrier: () => CommitBarrier | undefined
  readonly commitFailure: () => FailedCommit | undefined
  readonly commitSequence: () => bigint
  readonly diskFaulted: () => boolean
  readonly roomOwed: () => boolean
  assertAdmissible(): void
  runOperation<T>(operation: () => Promise<T>): Promise<T>
  syncHost(): DiskfsSyncHost
  settleBarrier(): Promise<void>
  admitGrowth(failure: FailedCommit): Promise<void>
  dropUnreachableBlocks(failure: FailedCommit): Promise<number>
  withOpRollback<T>(fn: () => Promise<T>): Promise<T>
  freezeWithRoom(): Promise<CommitBarrier>
  settleRoom(): Promise<void>
  settleFault(): Promise<void>
  rollbackIfFaulted(): void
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
      await admitPublication(host, turn, durable, stage)
      return applyPublicOp(host, turn, durable, op, stage)
    })
  }
  return options.turn ? apply(options.turn) : runPublication(apply)
}

/** On the chain, before opening a savepoint or asking for space. */
async function admitPublication(
  host: DiskfsPublicCommitHost,
  turn: PublicationTurn,
  durable: boolean,
  stage?: FileStageHandle,
): Promise<void> {
  const earlier = host.barrier()
  if (earlier && turn.mayYield) {
    throw new BusyPublication(() => awaitEpochOutcome(host.syncHost(), earlier.epoch.outcome))
  }
  await host.settleBarrier()
  const failure = host.commitFailure()
  if (failure && !durable) await host.admitGrowth(failure)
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
  try {
    const failure = host.commitFailure()
    if (failure) await host.dropUnreachableBlocks(failure)
    const result = await host.withOpRollback(async () => {
      const applied = await op()
      if (durable && !applied.replayedDurable) barrier = await host.freezeWithRoom()
      return applied
    })
    if (stage) {
      stage.tailUsed = 0
      stage.closed = true
      host.activeStages.delete(stage.stageId)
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
    return { ...result, receipt }
  } catch (error) {
    host.rollbackIfFaulted()
    throw error
  }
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
