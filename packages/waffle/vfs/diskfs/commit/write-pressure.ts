import type { AcceptedWritePressure } from "../../shared/engine-sync.js"
import {
  MutationKind,
  type AppliedMutation,
  type CommitReceipt,
  type PreparedMutation,
} from "../../types.js"
import {
  awaitEpochOutcome,
  type CommitBarrier,
  type DiskfsSyncHost,
  type Epoch,
} from "./commit-root.js"

/** Resident unfrozen blocks (4 MiB) that trigger an ordinary background save on an accepted write. */
export const PRESSURE_SAVE_BLOCKS = 1_024

/** Resident unfrozen blocks (8 MiB) at which the next ordinary write joins a running barrier. */
export const PRESSURE_WAIT_BLOCKS = 2_048

/** Discarded stage pages (1 MiB) that trigger pin-aware in-memory unreachable-block reclamation. */
export const STAGE_RECLAIM_THRESHOLD_BLOCKS = 256

const AcceptedStepKind = Object.freeze({
  SKIP: "skip",
  JOIN: "join",
  WAIT: "wait",
} as const)

type AcceptedStep =
  | { readonly kind: typeof AcceptedStepKind.SKIP }
  | { readonly kind: typeof AcceptedStepKind.JOIN; readonly epoch: Epoch }
  | {
      readonly kind: typeof AcceptedStepKind.WAIT
      readonly barrier: CommitBarrier
      readonly target: Epoch
    }

/** Volume-chain callbacks needed to save one accepted working epoch without starting work on stale epochs. */
export interface AcceptedEpochSyncHost extends DiskfsSyncHost {
  canAcceptPressureSync(): boolean
}

/**
 * Whether an incoming ordinary buffered write should join an already-running barrier before
 * applying. Never starts a new save on admission and never runs on non-writes or synchronous writes.
 */
export function shouldWaitForPressureBarrier(
  tx: PreparedMutation,
  barrier: CommitBarrier | undefined,
  unfrozenBlocks: number,
): boolean {
  if (tx.kind !== MutationKind.WRITE || !tx.waitAtPressure) return false
  if (barrier === undefined) return false
  return unfrozenBlocks >= PRESSURE_WAIT_BLOCKS
}

/**
 * Whether an incoming visible DiskFS publication should settle a running barrier before applying,
 * sharing the 8 MiB threshold with ordinary buffered writes.
 */
export function shouldWaitForPublicPressure(
  waitAtPressure: boolean,
  unfrozenBlocks: number,
): boolean {
  return waitAtPressure && unfrozenBlocks >= PRESSURE_WAIT_BLOCKS
}

function shouldReclaimDiscardedStages(
  discardedStageBlocks: number,
  unfrozenBlocks: number,
): boolean {
  if (discardedStageBlocks <= 0) return false
  return (
    discardedStageBlocks >= STAGE_RECLAIM_THRESHOLD_BLOCKS || unfrozenBlocks >= PRESSURE_SAVE_BLOCKS
  )
}

/** Tracks discarded stage pages since the last reclamation, freeze, or rollback. */
export class DiscardedStageTracker {
  private blocks = 0

  reset(): void {
    this.blocks = 0
  }

  async noteDiscarded(
    discardedBlocks: number,
    unfrozenBlocks: number,
    reclaim: () => Promise<number>,
  ): Promise<void> {
    this.blocks += discardedBlocks
    if (!shouldReclaimDiscardedStages(this.blocks, unfrozenBlocks)) return
    await reclaim()
  }
}

/** Extract an accepted write-pressure sample from a visible DiskFS publication result. */
export function publishedWritePressure(published: {
  readonly writeWatermark?: Promise<CommitReceipt>
  readonly unfrozenBlocks?: number
}): AcceptedWritePressure | undefined {
  if (!published.writeWatermark || published.unfrozenBlocks === undefined) return undefined
  return { epoch: published.writeWatermark, unfrozenBlocks: published.unfrozenBlocks }
}

/**
 * Sample resident unfrozen blocks on the volume chain after a positive write succeeded outside its
 * operation savepoint. Zero-byte, no-op, and non-write operations leave no pressure signal.
 */
export function attachWritePressure(
  tx: PreparedMutation,
  applied: AppliedMutation,
  unfrozenBlocks: number,
): AppliedMutation {
  if (tx.kind !== MutationKind.WRITE) return applied
  if (applied.noMutation || !applied.bytesWritten || applied.bytesWritten <= 0) return applied
  if (!applied.writeWatermark) return applied
  return { ...applied, unfrozenBlocks }
}

/**
 * Save `targetEpoch` only while it remains the current uncommitted working epoch on the volume
 * chain. Explicit freezes, rollbacks, detach/release, or prior recoverable commit failures retire
 * or disqualify the request without starting a redundant commit.
 */
export async function runAcceptedEpochSync(
  host: AcceptedEpochSyncHost,
  targetEpoch: Promise<CommitReceipt>,
): Promise<CommitReceipt | undefined> {
  for (;;) {
    if (host.working().outcome !== targetEpoch) return undefined
    const step = await host.runSerializedCommit(() => executeAcceptedStep(host, targetEpoch))
    if (step.kind === AcceptedStepKind.SKIP) return undefined
    if (step.kind === AcceptedStepKind.JOIN) {
      return awaitEpochOutcome(host, step.epoch.outcome)
    }
    await Promise.race([step.barrier.epoch.outcome.catch(() => undefined), step.target.retired])
  }
}

async function executeAcceptedStep(
  host: AcceptedEpochSyncHost,
  targetEpoch: Promise<CommitReceipt>,
): Promise<AcceptedStep> {
  const working = host.working()
  if (working.outcome !== targetEpoch) return { kind: AcceptedStepKind.SKIP }
  if (!host.canAcceptPressureSync()) return { kind: AcceptedStepKind.SKIP }
  const barrier = host.barrier()
  if (barrier) return { kind: AcceptedStepKind.WAIT, barrier, target: working }
  return { kind: AcceptedStepKind.JOIN, epoch: (await host.startCommit()).epoch }
}
