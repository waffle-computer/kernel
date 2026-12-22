import type { DiskfsAllocator } from "../allocator.js"
import type { CowBTree } from "../btree.js"
import type { ExtentDisk } from "../disk.js"
import { BLOCKS_PER_EXTENT } from "../format.js"
import { runBoundedTracingGc, type DiskfsGcHost } from "../gc/gc.js"
import type { DiskfsGcSchedule, DiskfsGcScheduleHost } from "../gc/gc-schedule.js"
import type { DiskRevisions } from "../revision-pins.js"
import type { DiskfsRoots } from "../root-record.js"
import type { CommitRoomHost } from "./commit-room.js"
import type { CommittedSnapshot } from "./commit-root.js"
import type { EpochBlocks } from "./epoch-blocks.js"
import { compareTrees, countHeldBlocks, findLiveBlocks } from "./live-blocks.js"

export interface DiskfsGcScheduleSource {
  readonly maxBlocks: bigint
  readonly allocator: DiskfsAllocator
  readonly disk: ExtentDisk
  readonly hasUncommittedWork: () => boolean
  readonly isHealthy: () => boolean
  readonly isClosing: () => boolean
  readonly barrierInFlight: () => boolean
  readonly siteIsFull: () => boolean
  readonly settleBarrier: () => Promise<void>
  readonly gcHost: () => DiskfsGcHost
  readonly wake: () => void
}

/** Build the `DiskfsGcScheduleHost` adapter for one `DiskfsDriver`. */
export function createDiskfsGcScheduleHost(src: DiskfsGcScheduleSource): DiskfsGcScheduleHost {
  return {
    maxBlocks: src.maxBlocks,
    usedBlocks: () => src.allocator.liveAllocatedBlocks,
    listExtents: () => src.allocator.listExtents(),
    hasUncommittedWork: src.hasUncommittedWork,
    isHealthy: src.isHealthy,
    isClosing: () => src.isClosing() || src.disk.holding === true,
    barrierInFlight: src.barrierInFlight,
    collect: async (reclaimEmptyExtents) => {
      await src.settleBarrier()
      // Rotating first frees even the last version of a file a full volume must replace.
      const host = src.gcHost()
      await host.rotateFallbackSlot()
      // If a page dies between saving a shorter tail and truncating the file, that room
      // is neither free in the volume nor available to the site. Keep it for reuse instead
      // while the reserve is short. Whole extents have their own recovery record.
      await runBoundedTracingGc(host, {
        reclaimEmptyExtents,
        minTailTruncateBlocks: src.siteIsFull() ? BLOCKS_PER_EXTENT : undefined,
      })
    },
    wake: src.wake,
  }
}

export interface DiskfsCommitRoomSource {
  readonly allocator: DiskfsAllocator
  readonly blocks: EpochBlocks
  readonly btree: CowBTree
  readonly disk: ExtentDisk
  readonly revisions: DiskRevisions
  readonly committed: () => CommittedSnapshot
  readonly workingRoots: () => DiskfsRoots
  readonly hasUncommittedWork: () => boolean
  readonly canCollect: () => boolean
  readonly gcSchedule: () => DiskfsGcSchedule | undefined
}

/** Build the `CommitRoomHost` adapter for one `DiskfsDriver`. */
export function createDiskfsCommitRoomHost(src: DiskfsCommitRoomSource): CommitRoomHost {
  const { allocator, blocks, btree, disk, revisions } = src
  return {
    workingFiles: () => ({
      length: Number(allocator.currentAllocatedBlocks),
      free: Number(allocator.freeBlockCount) + allocator.reservedMetadataCount,
    }),
    measureFiles: () => allocator.measureFiles(disk),
    blocksOnDisk: () => allocator.blocksOnDisk,
    freeBlocksOnDisk: () => allocator.freeBlocksOnDisk,
    saved: () => src.committed().allocator,
    findSaved: () => findLiveBlocks(btree, src.committed().roots),
    countHeld: ({ marks }) =>
      countHeldBlocks(
        revisions.pinned.values(),
        marks,
        (pbn) => allocator.isWritten(pbn) && !blocks.isNew(pbn),
      ),
    compare: () =>
      compareTrees(
        btree,
        src.committed().roots,
        src.workingRoots(),
        (pbn) => blocks.isNew(pbn),
        revisions.pinned.values(),
      ),
    hasUncommittedWork: src.hasUncommittedWork,
    canCollect: () => src.canCollect() && !disk.holding,
    collect: async () => src.gcSchedule()?.collectNow(),
  }
}
