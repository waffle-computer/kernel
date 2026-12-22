import type { InodeId } from "../../types.js"
import type { DiskfsAllocator } from "../allocator.js"
import type { CowBTree } from "../btree.js"
import { resumeReclaimingExtents, type DiskfsGcHost } from "../gc/gc.js"
import type { DiskfsRoots, RootRecord } from "../root-record.js"
import { sweepRecoveryTrees, type FileStageHandle } from "../stages.js"
import type { EpochBlocks } from "./epoch-blocks.js"

/** Hydrate the allocator from a durable root record and record its occupied extents. */
export async function loadDiskfsAllocator(
  allocator: DiskfsAllocator,
  btree: CowBTree,
  blocks: EpochBlocks,
  rootRecord: RootRecord,
): Promise<void> {
  await allocator.loadFromTrees(
    btree,
    rootRecord.roots.extents,
    rootRecord.roots.freeIntervals,
    rootRecord.roots.reservedIntervals,
    rootRecord.allocatedBlocks,
    rootRecord.highWaterMark,
  )
  for (const { extentId, allocatedBlocks } of allocator.listExtents())
    if (allocatedBlocks > 0) blocks.noteExtent(extentId)
}

export interface DiskfsCrashRecoveryHost {
  readonly btree: CowBTree
  readonly roots: DiskfsRoots
  readonly nextOwnerEpoch: () => bigint
  readonly reclaimDetachedSubtree: (ino: InodeId) => Promise<unknown>
  readonly setRecoveryCounts: (orphans: number, stages: number) => void
  readonly commitCleaned: () => Promise<void>
  readonly captureSnapshot: () => void
  readonly gcHost: () => DiskfsGcHost
}

/** Sweep persisted stages/orphans from a prior crash and resume any interrupted extent reclaim. */
export async function runDiskfsCrashRecovery(host: DiskfsCrashRecoveryHost): Promise<void> {
  const epoch = host.nextOwnerEpoch()
  const res = await sweepRecoveryTrees(host.btree, host.roots, epoch, async (ino) => {
    await host.reclaimDetachedSubtree(ino)
  })
  host.setRecoveryCounts(res.remainingOrphans, res.remainingStages)
  if (res.cleaned) {
    await host.commitCleaned()
  } else {
    host.captureSnapshot()
  }
  await resumeReclaimingExtents(host.gcHost())
}

/** Invalidate uncommitted stages, clear transient caches, and notify rollback listeners. */
export function finishDiskfsRollback(
  activeStages: Map<bigint, FileStageHandle>,
  caches: readonly { clear(): void }[],
  rollbackListeners: ReadonlySet<() => void>,
): void {
  for (const [id, stage] of Array.from(activeStages)) {
    if (!stage.dirtySinceCommit) continue
    stage.closed = true
    activeStages.delete(id)
  }
  for (const cache of caches) cache.clear()
  for (const listener of rollbackListeners) {
    try {
      listener()
    } catch {
      // Keep delivering rollback fences to all observers.
    }
  }
}
