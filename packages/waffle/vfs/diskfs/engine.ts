import { refusePending } from "../shared/pending.js"
import type { ArchiveMetadata } from "../archive/format.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { FilesystemUsage } from "../kernel/statfs.js"
import { BusyPublication, runPublication, type PublicationTurn } from "../shared/publication.js"
import type { TmpfsDriver } from "../tmpfs.js"
import {
  MutationKind,
  type AppliedMutation,
  type CallerContext,
  type CommitReceipt,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryPage,
  type EntryVersion,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type VolumeId,
  DriverKind,
} from "../types.js"
import { DiskfsAllocator, type AllocatorSnapshot } from "./allocator.js"
import { CowBTree, type BTreeStorage } from "./btree.js"
import {
  decodeDirEntry,
  digestToHex,
  diskVersionTokens,
  type DiskVersionTokens,
  encodeInode,
  type DiskInode,
  type ExtentStateRecord,
  type FreeIntervalRecord,
  type ReceiptRecord,
} from "./codec.js"
import {
  compactSparseExtents,
  type CompactionOptions,
  type CompactionResult,
  type DiskfsCompactionHost,
} from "./compaction.js"
import {
  awaitEpochOutcome,
  encodeDiskfsCommitRoot,
  openEpoch,
  publishDiskfsCommitRootBarrier,
  runDiskfsSync,
  type CommitBarrier,
  type CommittedSnapshot,
  type DiskfsCommitRoot,
  type DiskfsSyncHost,
} from "./commit/commit-root.js"
import { publicationFault, type ExtentDisk } from "./disk.js"
import { BLOCKS_PER_EXTENT, bytesToUuid, type PhysicalRef } from "./format.js"
import {
  resumeReclaimingExtents,
  runBoundedTracingGc,
  type DiskfsGcHost,
  type GcMetrics,
  type GcOptions,
} from "./gc.js"
import { ReadEpochs, type GcPacerOptions } from "./gc-pacer.js"
import { DiskfsGcSchedule, type DiskfsGcScheduleHost } from "./gc-schedule.js"
import { KeyTag, encodeDirEntryKey, encodeU64Key, validateDiskfsKey } from "./keys.js"
import { DiskInodeCache } from "./inode-cache.js"
import { DiskReadView } from "./read-view.js"
import { applyDiskfsMutation, type DiskfsMutationHost } from "./mutations.js"
import {
  applyDiskfsPublishSealedTree,
  applyDiskfsReplaceContent,
  applyDiskfsReplaceSymlinkWithReceipt,
  applyDiskfsUnpublishSealedTree,
  bootstrapDiskfsVolume,
  reclaimDetachedSubtreeIfDir,
  restoreDiskfsArchiveMetadata,
  type DiskfsPublicOpResult,
  type DiskfsPublishTreeOptions,
  type DiskfsReplaceContentOptions,
  type DiskfsReplaceSymlinkOptions,
  type DiskfsUnpublishTreeOptions,
} from "./public-ops.js"
import {
  assertDiskFullEntryVersion,
  cacheDiskDataBlock,
  createDiskDirEntryOps,
  deleteDiskInodeAndBlocks,
  reclaimDiskOpenOrphanIfDead,
  readDiskDataBlock,
  readDiskDirectoryPage,
  readDiskFileRange,
  readDiskParentLinks,
  readDiskRawBlock,
  readDiskRawBlockDirect,
  warmDiskMetadataTrees,
  type CachedDataBlock,
  type DiskDirEntryHost,
  type DiskReadHelperHost,
} from "./read-helpers.js"
import {
  DiskRevisions,
  PendingBlockStore,
  createOpenVersionCounter,
  mintOpenVersion,
} from "./revision-pins.js"
import { cloneRoots, type DiskfsRoots, type RootRecord } from "./root-record.js"
import {
  appendToFileStageAtomically,
  cleanupFileStage,
  applyDiskFileStage,
  createFileStage,
  reconcileOpReceipt,
  sweepRecoveryTrees,
  type DiskfsStageHost,
  type FileStageHandle,
  type StageCommitOptions,
} from "./stages.js"
import { FullVolume } from "./commit/full-volume.js"
import { FailedCommit, mayFreeSpace } from "./commit/failed-commit.js"
import { EpochBlocks, type EpochBlocksHost } from "./commit/epoch-blocks.js"
import { CommitRoom, type CommitRoomHost } from "./commit/commit-room.js"
import { compareTrees, countHeldBlocks, findLiveBlocks } from "./commit/live-blocks.js"
import { dropWaitingBlocks } from "./commit/waiting-blocks.js"
import { SpaceReserve } from "./commit/space-reserve.js"
import { VolumeRelease, type VolumeReleaseHost } from "./commit/volume-release.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OpenInodes } from "./open-inodes.js"
import { mergeNestedUndo, openOpUndo, revertPendingBlockUndo } from "./op-undo.js"
import { allocateDeviceId } from "../device-ids.js"

export type { FileStageHandle } from "./stages.js"

const DEFAULT_MAX_BLOCKS = BigInt(256 * BLOCKS_PER_EXTENT) // 2 GiB cap in Storage 1A
const DEFAULT_NODE_CACHE_LIMIT = 2048
const DEFAULT_DATA_CACHE_LIMIT = 4096

interface PublishOptions {
  readonly durable?: boolean
  readonly turn?: PublicationTurn
}

type PublishMutation = Pick<
  DiskfsPublicOpResult,
  "mutationSeq" | "replayed" | "replayedDurable" | "replayedCommit"
>
type Published<T> = T & { readonly receipt: CommitReceipt }

interface CommitOptions {
  /** A collection's own commit: it carries nothing but what the collector changed. */
  readonly collection?: boolean
  readonly pendingGcFree?: readonly FreeIntervalRecord[]
}

export interface DiskfsOpenOptions {
  readonly volumeId?: VolumeId
  readonly expectedUuid?: Uint8Array
  readonly devId?: bigint
  readonly readOnly?: boolean
  readonly formatIfEmpty?: boolean
  readonly maxBlocks?: bigint
  readonly nodeCacheLimit?: number
  readonly dataCacheLimit?: number
  readonly rootMode?: number
  readonly uid?: number
  readonly gid?: number
  /** Automatic GC pacing (`gc-pacer.ts`); `false` leaves collection to explicit `collectGarbage()`. */
  readonly autoGc?: false | GcPacerOptions
}

/**
 * Persistent CoW B+tree diskfs driver (Storage 1A — Spec Sections 6, 7, 15).
 * Provides append-only crash-atomic allocation over 8 MiB OPFS extents or 4 KiB IDB blocks,
 * O(1) cold 4 KiB block paging, streamed FileStage, orphan recovery, and operation receipts.
 */
export class DiskfsDriver implements FilesystemDriver {
  readonly kind = DriverKind.DISKFS
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId = 1n
  readonly readOnlyDriver: boolean
  readonly uuid: Uint8Array

  private readonly disk: ExtentDisk
  private readonly versions: DiskVersionTokens
  private readonly maxBlocks: bigint
  private readonly full: FullVolume
  private readonly rollbackListeners = new Set<() => void>()
  private readonly openContentCounter = createOpenVersionCounter()
  private readonly openMetadataCounter = createOpenVersionCounter()
  private readonly btree: CowBTree
  private readonly allocator = new DiskfsAllocator()
  private readonly dataCache = new Map<bigint, CachedDataBlock>()
  private readonly inodeCache = new DiskInodeCache()
  private readonly dataCacheLimit: number
  private readonly pendingBlocks = new PendingBlockStore()
  private readonly blocks: EpochBlocks
  /** At most one root barrier is in flight; roots publish strictly in sequence. */
  private barrier: CommitBarrier | undefined
  /** The disk was found broken, by a failed barrier or any other call; the next chain turn rolls back. */
  private faultRollbackPending = false
  private working = openEpoch()
  /** Set when release starts: new operations are refused so the final flush covers every ack. */
  private closing = false
  private readonly openInodes = new OpenInodes()
  private readonly revisions = new DiskRevisions(({ inode, pinnedPending, btree }) => {
    if (btree) this.full.noteRevisionClosed()
    this.pendingBlocks.releaseSnapshot(pinnedPending)
    this.scheduleOrphanReclaim(inode)
  })
  private readonly activeStages = new Map<bigint, FileStageHandle>()
  private reclamationDisabledLatched = false
  private readonly gcSchedule: DiskfsGcSchedule | undefined
  /** Set where the disk can hold room back. */
  private readonly room: CommitRoom | undefined
  /** Reads holding working roots across awaits; a collection waits for those in flight. */
  private readonly reads = new ReadEpochs()

  private activeSlot: 0 | 1
  private commitSequence: bigint
  private nextIno: bigint
  private nextIncarnation: bigint
  private mutationSeq: bigint
  private ownerEpoch: bigint
  /** Working roots: ops change them as they go. */
  private roots: DiskfsRoots
  private readonly view: DiskReadView
  private readonly readHost: DiskReadHelperHost
  private openOrphanCount = 0
  private persistedStageCount = 0
  private inRecovery = false
  private inCommit = false
  private dirty = false
  /** The volume broke and took writes back that no commit holds. */
  private lostWork = false
  private publicationFaulted = false
  /**
   * Why the last commit found no room, while what it left uncommitted waits for one that lands.
   * Set only while `dirty`, so the next sync has that work to commit.
   */
  private commitFailure: FailedCommit | undefined
  private released = false
  /** Set by `relinquish()`: the volume will not write again. */
  private relinquished = false
  private committed!: CommittedSnapshot
  private commitChain: Promise<void> = Promise.resolve()
  private releasing: Promise<void> | undefined
  private readonly retirement = new VolumeRelease(this.releaseHost())

  private constructor(
    disk: ExtentDisk,
    uuid: Uint8Array,
    activeSlot: 0 | 1,
    commitSequence: bigint,
    rootRecord: RootRecord,
    readOnly: boolean,
    options: DiskfsOpenOptions,
  ) {
    this.disk = disk
    this.uuid = new Uint8Array(uuid)
    const uuidHex = bytesToUuid(uuid)
    this.volumeId = options.volumeId ?? uuidHex
    this.devId = options.devId ?? allocateDeviceId()
    this.versions = diskVersionTokens(`${this.volumeId}:${uuidHex}`, this.devId)
    this.readOnlyDriver = readOnly
    this.maxBlocks = options.maxBlocks ?? DEFAULT_MAX_BLOCKS
    this.full = new FullVolume({
      maxBlocks: this.maxBlocks,
      allocator: this.allocator,
      disk,
      recoveryItems: () => this.persistedStageCount + this.openOrphanCount,
      commitTail: () => this.commitChain,
      faulted: () => this.isFaulted,
      retired: () => this.closing || this.relinquished,
      hasOpenRevisions: () => this.revisions.blockBacked,
      hasPage: async (key) => Boolean(await this.btree.getRaw(this.roots.fileBlocks, key)),
      dirty: () => this.hasUncommittedWork(),
      load: (ino) => this.inodeCache.loadWorking(this.btree, this.roots.inodes, ino),
      failure: () => this.commitFailure,
      waiting: () => this.pendingBlocks.size,
      retryCommit: () => this.commitInternal(),
      drop: (failure) => this.dropUnreachableBlocks(failure),
      collect: (error) => this.gcSchedule?.collectBeforeRetry(error),
    })
    this.dataCacheLimit = options.dataCacheLimit ?? DEFAULT_DATA_CACHE_LIMIT

    this.activeSlot = activeSlot
    this.commitSequence = commitSequence
    this.nextIno = rootRecord.nextIno
    this.nextIncarnation = rootRecord.nextIncarnation
    this.mutationSeq = rootRecord.mutationSeq
    this.ownerEpoch = rootRecord.ownerEpoch
    this.roots = cloneRoots(rootRecord.roots)

    this.blocks = new EpochBlocks(this.epochBlocksHost())
    const storage: BTreeStorage = {
      readNode: (ref) => this.readRawBlock(ref.pbn),
      readNodeDirect: (ref) => this.readRawBlockDirectFromDisk(ref.pbn),
      allocateAndWriteNode: (bytes, incarnation, precomputedCrc) =>
        this.blocks.addNode(bytes, incarnation, precomputedCrc),
      canUpdateNodeInPlace: (pbn) => this.blocks.canRewriteNode(pbn),
      updateNodeInPlace: (pbn, bytes, incarnation, crc) =>
        this.blocks.rewriteNode(pbn, bytes, incarnation, crc),
      nextIncarnation: () => this.allocIncarnation(),
    }
    this.btree = new CowBTree(storage, {
      maxCachedPages: options.nodeCacheLimit ?? DEFAULT_NODE_CACHE_LIMIT,
      validateKey: validateDiskfsKey,
    })
    this.view = new DiskReadView(this.btree, this.reads, this.inodeCache, () => this.roots)
    this.readHost = {
      disk: this.disk,
      btree: this.btree,
      pendingBlocks: this.pendingBlocks,
      dataCache: this.dataCache,
      dataCacheLimit: this.dataCacheLimit,
      syncDiskFault: () => this.syncDiskFault(),
    }
    this.committed = this.captureSnapshot()
    if (!readOnly && options.autoGc !== false) {
      const reserve = SpaceReserve.of(disk)
      this.room =
        reserve && new CommitRoom(this.commitRoomHost(), reserve, rootRecord.borrowedBlocks)
      this.gcSchedule = new DiskfsGcSchedule(this.gcScheduleHost(), reserve, options.autoGc)
    }
  }

  /** Open an existing diskfs volume or format a fresh one when `formatIfEmpty: true`. */
  static async open(disk: ExtentDisk, options: DiskfsOpenOptions = {}): Promise<DiskfsDriver> {
    const boot = await bootstrapDiskfsVolume(disk, options)
    if (boot.fresh) {
      const driver = new DiskfsDriver(disk, boot.uuid, 1, 0n, boot.rootRecord, false, options)
      driver.roots.inodes = await driver.btree.put(
        driver.roots.inodes,
        encodeU64Key(KeyTag.INODE, 1n),
        encodeInode(boot.rootInode),
      )
      driver.dirty = true
      await driver.commitInternal()
      driver.gcSchedule?.start()
      return driver
    }
    const driver = new DiskfsDriver(
      disk,
      boot.uuid,
      boot.activeSlot,
      boot.commitSequence,
      boot.rootRecord,
      boot.effectiveReadOnly,
      options,
    )
    await driver.initAllocatorFromRoots(boot.rootRecord)
    if (!boot.effectiveReadOnly) {
      await driver.runCrashRecovery()
    }
    await warmDiskMetadataTrees(driver.readHelperHost(), driver.roots)
    driver.gcSchedule?.start()
    return driver
  }

  get currentCommitSequence(): bigint {
    return this.commitSequence
  }

  get currentOwnerEpoch(): bigint {
    return this.ownerEpoch
  }

  get currentAllocatedBlocks(): bigint {
    return this.allocator.currentAllocatedBlocks
  }

  get freeBlocksOnDisk(): number {
    return this.allocator.freeBlocksOnDisk
  }

  get freeBlockCount(): bigint {
    return this.allocator.freeBlockCount
  }

  get reservedMetadataBlockCount(): number {
    return this.allocator.reservedMetadataCount
  }

  statfs(): Promise<FilesystemUsage> {
    return this.full.statfs()
  }

  listExtentStates(): readonly ExtentStateRecord[] {
    return this.allocator.listExtents()
  }

  /** Run one bounded tracing GC cycle (§7.4), reclaiming unreachable blocks, tails, and empty extents. */
  async collectGarbage(options: GcOptions = {}): Promise<GcMetrics> {
    this.assertAdmissible()
    return this.runSerializedCommit(async () => {
      await this.commitBeforeCollection()
      return runBoundedTracingGc(this.gcHost(), options)
    })
  }

  /** A collection that fails rolls back to the durable state, so it starts from that state. */
  private async commitBeforeCollection(): Promise<void> {
    await this.settleBarrier()
    if (this.hasUncommittedWork()) await this.commitInternal()
  }

  /** Writes or stage appends no commit holds yet. */
  private hasUncommittedWork(): boolean {
    if (this.dirty) return true
    for (const stage of this.activeStages.values()) if (stage.dirtySinceCommit) return true
    return false
  }

  private gcScheduleHost(): DiskfsGcScheduleHost {
    return {
      maxBlocks: this.maxBlocks,
      usedBlocks: () => this.allocator.liveAllocatedBlocks,
      listExtents: () => this.allocator.listExtents(),
      hasUncommittedWork: () => this.hasUncommittedWork(),
      isHealthy: () => {
        this.syncDiskFault()
        return !this.released && !this.publicationFaulted
      },
      isClosing: () => this.closing || this.relinquished || this.disk.holding === true,
      barrierInFlight: () => this.barrier !== undefined,
      collect: async (reclaimEmptyExtents) => {
        await this.settleBarrier()
        // Rotating first frees even the last version of a file a full volume must replace.
        const host = this.gcHost()
        await host.rotateFallbackSlot()
        // If a page dies between saving a shorter tail and truncating the file, that room
        // is neither free in the volume nor available to the site. Keep it for reuse instead
        // while the reserve is short. Whole extents have their own recovery record.
        await runBoundedTracingGc(host, {
          reclaimEmptyExtents,
          minTailTruncateBlocks: this.room?.siteIsFull ? BLOCKS_PER_EXTENT : undefined,
        })
      },
      wake: () => void this.runSerializedCommit(() => Promise.resolve()),
    }
  }

  private commitRoomHost(): CommitRoomHost {
    const { allocator, blocks, btree, disk, revisions } = this
    return {
      workingFiles: () => ({
        length: Number(allocator.currentAllocatedBlocks),
        free: Number(allocator.freeBlockCount) + allocator.reservedMetadataCount,
      }),
      measureFiles: () => allocator.measureFiles(disk),
      blocksOnDisk: () => allocator.blocksOnDisk,
      freeBlocksOnDisk: () => allocator.freeBlocksOnDisk,
      saved: () => this.committed.allocator,
      findSaved: () => findLiveBlocks(btree, this.committed.roots),
      countHeld: ({ marks }) =>
        countHeldBlocks(
          revisions.pinned.values(),
          marks,
          (pbn) => allocator.isWritten(pbn) && !blocks.isNew(pbn),
        ),
      compare: () =>
        compareTrees(
          btree,
          this.committed.roots,
          this.roots,
          (pbn) => blocks.isNew(pbn),
          revisions.pinned.values(),
        ),
      hasUncommittedWork: () => this.hasUncommittedWork(),
      canCollect: () => {
        this.syncDiskFault()
        return !this.publicationFaulted && !this.relinquished && !disk.holding
      },
      collect: async () => this.gcSchedule?.collectNow(),
    }
  }

  /** Relocate live blocks out of sparse extents into locality-grouped extents and reclaim empty extents (§7.4). */
  async compact(options: CompactionOptions = {}): Promise<CompactionResult> {
    this.assertAdmissible()
    return this.runSerializedCommit(async () => {
      await this.commitBeforeCollection()
      return compactSparseExtents(this.compactionHost(), options)
    })
  }

  /** Perform a lightweight no-reuse commit rotating the older superblock slot (§7.4). */
  async rotateFallbackSlot(): Promise<void> {
    this.assertAdmissible()
    await this.runSerializedCommit(async () => {
      this.assertWritable()
      this.dirty = true
      await this.commitInternal()
    })
  }

  /**
   * Let go of storage without retiring, as one commit-chain turn: settle the barrier, commit any
   * uncommitted work, then `closeGate`, which holds later disk requests and lets those in flight
   * settle. Every acknowledged write is then on disk, and the volume can detach; collections stay
   * off while the disk holds requests. Once `signal` aborts, the turn stops at its next step; the
   * caller then opens the gate again and nothing is lost.
   */
  park(closeGate: (signal: AbortSignal) => Promise<void>, signal: AbortSignal): Promise<void> {
    return this.runSerializedCommit(async () => {
      signal.throwIfAborted()
      await this.whenBarrierSettled()
      this.rollbackIfFaulted()
      this.assertSyncable()
      if (!this.readOnlyDriver && this.hasUncommittedWork()) await this.commitInternal()
      signal.throwIfAborted()
      await closeGate(signal)
    })
  }

  lookup(
    _context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined> {
    return this.reads.run(async () => {
      // One snapshot for the entry and its inode: a rename between the two may free the old target.
      const { dirEntries, inodes } = this.view.roots
      const dir = await this.view.directory(directory, inodes)
      const raw = await this.btree.getRaw(dirEntries, encodeDirEntryKey(dir.ino, name))
      if (!raw) return undefined
      const entry = decodeDirEntry(raw)
      const target = await this.view.inode(entry.targetIno, inodes)
      return {
        inode: this.versions.record(target),
        entryVersion: this.versions.entryVersion(dir.ino, entry.entryVersion),
      }
    })
  }

  getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    return this.reads.run(async () => this.versions.record(await this.view.inode(inode)))
  }

  readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    return this.reads.run(async () => {
      const node = await this.view.inode(inode)
      if (node.kind !== NodeKinds.SYMLINK || !node.inlineData) {
        throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
      }
      return { target: new Uint8Array(node.inlineData), magicLink: false }
    })
  }

  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    return this.revisions.readPages(revision, startPage, pageCount, (ref, pinned) =>
      this.readDataBlock(ref, pinned),
    )
  }

  /** Cold 4 KiB block paging: reads ONLY the blocks touched by [offset, offset + into.length). */
  readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    return this.reads.run(async () => {
      const { inodes, fileBlocks } = this.view.roots
      const node = await this.view.inode(inode, inodes)
      if (node.pending) refusePending()
      return readDiskFileRange(this.readHelperHost(), node, fileBlocks, offset, into)
    })
  }

  readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    return this.reads.run(async () => {
      const { inodes, dirEntries } = this.view.roots
      await this.view.directory(inode, inodes)
      return readDiskDirectoryPage(this.btree, dirEntries, inode, cursor, limit)
    })
  }

  async apply(_context: CallerContext, tx: PreparedMutation): Promise<AppliedMutation> {
    this.assertAdmissible()
    return this.runOperation(() => this.full.apply(tx, () => this.applyMutation(tx)))
  }

  private applyMutation(tx: PreparedMutation): Promise<AppliedMutation> {
    const apply = () => {
      this.assertWritable()
      return this.withOpRollback(
        () => applyDiskfsMutation(this.mutationHost(), tx),
        mayFreeSpace(tx),
      )
    }
    const prior = tx.kind === MutationKind.WRITE ? tx.afterWrite : undefined
    if (prior && prior !== this.working.outcome && prior !== this.barrier?.epoch.outcome) {
      return prior.then(apply)
    }
    return apply()
  }

  private mutationHost(): DiskfsMutationHost {
    return {
      btree: this.btree,
      roots: this.roots,
      allocIno: () => this.nextIno++,
      allocIncarnation: () => this.allocIncarnation(),
      allocEntrySeq: () => this.allocIncarnation(),
      nextContentVersion: (current) => this.nextContentVersion(current),
      nextMetadataVersion: (current) => this.nextMetadataVersion(current),
      nextMutationSeq: () => ++this.mutationSeq,
      currentMutationSeq: () => this.mutationSeq,
      writeWatermark: this.working.outcome,
      markDirty: () => {
        this.dirty = true
      },
      requireInode: (ino) => this.requireInode(ino),
      requireDirectory: (ino) => this.requireDirectory(ino),
      putInode: (node) => this.putInode(node),
      ...this.dirEntryOps(),
      allocateDataBlock: (bytes, owned) => this.blocks.addData(bytes, owned),
      readDataBlock: (ref) => this.readDataBlock(ref),
      getDirectoryParent: (ino) => this.parentLinkOf(ino),
      assertFullEntryVersion: (parentIno, existingRaw, expected) =>
        this.assertFullEntryVersion(parentIno, existingRaw, expected),
      formatContentVersion: this.versions.contentVersion,
      formatMetadataVersion: this.versions.metadataVersion,
      formatEntryVersion: this.versions.entryVersion,
      toRecord: this.versions.record,
    }
  }

  /** Single commit coordinator; delegates epoch freezing and off-chain barrier waits to `commit-root.ts`. */
  sync(_throughMutation: bigint, writeWatermark?: Promise<CommitReceipt>): Promise<CommitReceipt> {
    return runDiskfsSync(this.syncHost(), writeWatermark)
  }

  private syncHost(): DiskfsSyncHost {
    return {
      readOnlyDriver: this.readOnlyDriver,
      working: () => this.working,
      barrier: () => this.barrier,
      dirty: () => this.dirty,
      faultRollbackPending: () => this.faultRollbackPending,
      assertSyncable: () => this.assertSyncable(),
      durableReceipt: () => this.durableReceipt(),
      settleFault: () => this.settleFault(),
      startCommit: () => this.startCommit(),
      runSerializedCommit: (fn) => this.runSerializedCommit(fn),
    }
  }

  private assertSyncable(): void {
    this.assertUnfaulted()
    if (this.released) throw new VfsErrnoError(Errno.EIO, "Filesystem is closed")
  }

  /** A faulted volume answers every request with its fault, lost storage first, even once closed. */
  private assertUnfaulted(): void {
    this.syncDiskFault()
    if (this.publicationFaulted) throw publicationFault(this.disk)
  }

  private durableReceipt(): CommitReceipt {
    return {
      kind: "durable",
      volume: this.volumeId,
      commit: this.commitSequence,
      throughMutation: this.committed.mutationSeq,
    }
  }

  async captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    return this.runSerializedCommit(async () => {
      const node = await this.requireInode(inode)
      if (node.kind !== NodeKinds.FILE) throw new VfsErrnoError(Errno.EISDIR, "Not a regular file")
      if (node.pending) refusePending()
      const fileIdentity = this.versions.fileIdentity(node)
      const contentVersion = this.versions.contentVersion(node.contentVersion)
      const metadataVersion = this.versions.metadataVersion(node.metadataVersion)
      const revisionToken = this.revisions.pin({
        node,
        contentVersion,
        fileBlocksRoot: this.roots.fileBlocks,
        pinPendingBlocks: () => this.pendingBlocks.pinSnapshot(),
        liveTree: this.btree,
        minAllocatedBlocks: this.allocator.currentAllocatedBlocks,
        minHighWaterMark: this.allocator.currentHighWaterMark,
        readRawBlock: (pbn, pinnedPending) => this.readRawBlock(pbn, pinnedPending),
      })
      const verifiedDigest = node.verifiedDigest ? digestToHex(node.verifiedDigest) : undefined
      return {
        inode: node.ino,
        fileIdentity,
        contentVersion,
        metadataVersion,
        size: node.size,
        revisionToken,
        ...(verifiedDigest ? { verifiedDigest } : {}),
      }
    })
  }

  releaseRevision(revision: ContentRoot): void {
    this.revisions.release(revision.revisionToken)
  }

  retainOpen(inode: InodeId): void {
    this.openInodes.retain(inode)
  }

  tryRetainOpen(inode: InodeId): boolean {
    if (this.view.isClaimed(inode)) return false
    this.retainOpen(inode)
    return true
  }

  releaseOpen(inode: InodeId): void {
    if (this.openInodes.release(inode)) this.scheduleOrphanReclaim(inode)
  }

  /** True when an open orphan for `inode` may be reclaimed: no pins, opens, or volume faults. */
  private canReclaimOrphan(inode: InodeId): boolean {
    return (
      this.openOrphanCount > 0 &&
      !this.readOnlyDriver &&
      !this.released &&
      !this.publicationFaulted &&
      !this.isHeld(inode)
    )
  }

  /** An open reference or a pinned revision keeps the inode, also once nothing links to it. */
  private isHeld(inode: InodeId): boolean {
    return this.openInodes.has(inode) || this.revisions.holds(inode)
  }

  /** Reclaim an unlinked inode after its last open handle or revision lease goes away. */
  private scheduleOrphanReclaim(inode: InodeId): void {
    // Release refuses new work; a reclaim admitted earlier still runs before its final sync.
    if (this.closing || this.relinquished || !this.canReclaimOrphan(inode)) return
    void this.runOperation(async () => {
      if (!this.canReclaimOrphan(inode)) return
      await this.full.keep(() => this.withOpRollback(() => this.reclaimOpenOrphanIfDead(inode)))
    }).catch(() => undefined)
  }

  getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    return this.reads.run(() => this.parentLinkOf(inode, this.view.roots.reverseLinks))
  }

  /** Ops call this directly: a read entered inside an op would wait on the op's own read hold. */
  private async parentLinkOf(
    inode: InodeId,
    reverseLinks = this.roots.reverseLinks,
  ): Promise<ParentLink | undefined> {
    if (inode === this.rootInode) return undefined
    const { links } = await readDiskParentLinks(this.btree, reverseLinks, inode, 1)
    return links[0]
  }

  getRemovedDirectoryParent(inode: InodeId): InodeId | undefined {
    return this.openInodes.removedParentOf(inode)
  }

  getParentLinks(
    inode: InodeId,
    limit = 512,
  ): Promise<{ readonly links: readonly ParentLink[]; readonly truncated: boolean }> {
    const max = Math.max(1, limit)
    return this.reads.run(() =>
      readDiskParentLinks(this.btree, this.view.roots.reverseLinks, inode, max),
    )
  }

  private stageHost(): DiskfsStageHost {
    return {
      btree: this.btree,
      roots: this.roots,
      committedReceiptsRoot: this.committed.roots.receipts,
      activeStages: this.activeStages,
      ownerEpoch: this.ownerEpoch,
      commitSequence: this.commitSequence,
      readOnlyDriver: this.readOnlyDriver,
      released: this.released,
      allocIno: () => this.nextIno++,
      allocIncarnation: () => this.allocIncarnation(),
      nextContentVersion: (current) => this.nextContentVersion(current),
      nextMetadataVersion: (current) => this.nextMetadataVersion(current),
      nextMutationSeq: () => ++this.mutationSeq,
      markDirty: () => {
        this.dirty = true
      },
      tryGetInodeRecord: async (ino) => {
        const node = await this.inodeCache.loadWorking(this.btree, this.roots.inodes, ino)
        return node && this.versions.record(node)
      },
      onStageCreated: () => {
        this.persistedStageCount++
      },
      onStageRemoved: () => {
        if (this.persistedStageCount > 0) this.persistedStageCount--
      },
      onOrphanRemoved: () => {
        if (this.openOrphanCount > 0) this.openOrphanCount--
      },
      requireInode: (ino) => this.requireInode(ino),
      requireDirectory: (ino) => this.requireDirectory(ino),
      putInode: (node) => this.putInode(node),
      ...this.dirEntryOps(),
      beginReclaiming: (ino) => !this.isHeld(ino) && this.view.claim(ino),
      endReclaiming: (ino) => this.view.releaseClaim(ino),
      deleteInodeAndBlocks: (ino) => this.deleteInodeAndBlocks(ino),
      allocateDataBlock: (bytes) => this.blocks.addData(bytes),
      flushPendingBlocksToDiskOnly: () => this.blocks.spill(),
      assertFullEntryVersion: (parentIno, existingRaw, expected) =>
        this.assertFullEntryVersion(parentIno, existingRaw, expected),
      formatEntryVersion: this.versions.entryVersion,
      toRecord: this.versions.record,
    }
  }

  /** Begin a streamed FileStage whose 4 KiB blocks stream to disk under bounded RAM. */
  async openFileStage(
    options: { readonly mode?: number; readonly uid?: number; readonly gid?: number } = {},
  ): Promise<FileStageHandle> {
    this.assertAdmissible()
    return this.runOperation(async () => {
      this.assertWritable()
      if (this.commitFailure) await this.full.admitGrowth(this.commitFailure)
      return this.full.grow(() =>
        this.withOpRollback(() => createFileStage(this.stageHost(), options)),
      )
    })
  }

  /** Stream bytes into an active FileStage, flushing completed 4 KiB blocks directly to disk. */
  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    this.assertAdmissible()
    await this.runOperation(async () => {
      this.assertWritable()
      if (this.commitFailure) await this.full.admitGrowth(this.commitFailure)
      return this.full.grow(() =>
        this.withOpRollback(() => appendToFileStageAtomically(this.stageHost(), stage, chunk)),
      )
    })
  }

  /** Current monotonic mutation sequence on this volume (never fabricated from wall clock). */
  currentMutationSeq(): bigint {
    return this.mutationSeq
  }

  /** Atomically publish a streamed FileStage into `(parentIno, name)` with optional opId receipt. */
  async commitFileStage(
    stage: FileStageHandle,
    parentIno: InodeId,
    name: Uint8Array,
    options: StageCommitOptions & PublishOptions = {},
  ): Promise<Published<DiskfsPublicOpResult>> {
    return this.runDiskfsPublicOp(
      options,
      () => applyDiskFileStage(this.stageHost(), stage, parentIno, name, options),
      stage,
    )
  }

  /** Internal owner-authorized archive metadata/seal restoration (§16.2). */
  async restoreArchiveMetadata(ino: InodeId, meta: ArchiveMetadata): Promise<void> {
    this.assertAdmissible()
    await this.runOperation(() => {
      this.assertWritable()
      return this.withOpRollback(() => restoreDiskfsArchiveMetadata(this.stageHost(), ino, meta))
    })
  }

  /** Atomically replace an existing file's content from a finished FileStage via CoW B+tree re-keying. */
  replaceContentFromStage(
    stage: FileStageHandle,
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsReplaceContentOptions & PublishOptions,
  ): Promise<Published<DiskfsPublicOpResult>> {
    return this.runDiskfsPublicOp(
      options,
      () => applyDiskfsReplaceContent(this.stageHost(), stage, parentIno, name, options),
      stage,
    )
  }

  /** Atomically replace a symlink entry and persist a durable opId receipt. */
  replaceSymlinkWithReceipt(
    parentIno: InodeId,
    name: Uint8Array,
    targetBytes: Uint8Array,
    options: DiskfsReplaceSymlinkOptions & PublishOptions,
  ): Promise<Published<DiskfsPublicOpResult>> {
    return this.runDiskfsPublicOp(options, () =>
      this.full.grow(() =>
        applyDiskfsReplaceSymlinkWithReceipt(
          this.stageHost(),
          parentIno,
          name,
          targetBytes,
          options,
        ),
      ),
    )
  }

  /** Atomically publish a sealed directory tree into `(parentIno, name)` with durable opId receipt. */
  publishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    source: TmpfsDriver,
    options: DiskfsPublishTreeOptions & PublishOptions,
  ): Promise<Published<DiskfsPublicOpResult>> {
    return this.runDiskfsPublicOp(options, () =>
      this.full.grow(() =>
        applyDiskfsPublishSealedTree(this.stageHost(), parentIno, name, source, options),
      ),
    )
  }

  /** Atomically retire a published `treeSealed` directory with durable `detached-tree` receipt. */
  unpublishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsUnpublishTreeOptions & { readonly turn?: PublicationTurn },
  ) {
    return this.runDiskfsPublicOp(options, () =>
      applyDiskfsUnpublishSealedTree(this.stageHost(), parentIno, name, options),
    )
  }

  /** A direct call owns its wait. A rooted call leaves it to the enclosing namespace turn. */
  private runDiskfsPublicOp<T extends PublishMutation>(
    options: PublishOptions,
    op: () => Promise<T>,
    stage?: FileStageHandle,
  ): Promise<Published<T>> {
    const apply = async (turn: PublicationTurn) => {
      this.assertAdmissible()
      return this.runOperation(async () => {
        const durable = options.durable !== false
        await this.admitPublication(turn, durable, stage)
        return this.applyPublicOp(turn, durable, op, stage)
      })
    }
    return options.turn ? apply(options.turn) : runPublication(apply)
  }

  /** On the chain, before opening a savepoint or asking for space. */
  private async admitPublication(
    turn: PublicationTurn,
    durable: boolean,
    stage?: FileStageHandle,
  ): Promise<void> {
    const earlier = this.barrier
    if (earlier && turn.mayYield) {
      throw new BusyPublication(() => awaitEpochOutcome(this.syncHost(), earlier.epoch.outcome))
    }
    await this.settleBarrier()
    if (this.commitFailure && !durable) await this.full.admitGrowth(this.commitFailure)
    if (stage && (stage.closed || !this.activeStages.has(stage.stageId))) {
      throw new VfsErrnoError(Errno.EBADF, "FileStage is closed")
    }
  }

  /**
   * Freeze under the operation's savepoint. A refusal leaves the earlier dirty work and the
   * stage intact. After freeze the change is visible and the stage can never be used again.
   */
  private async applyPublicOp<T extends PublishMutation>(
    turn: PublicationTurn,
    durable: boolean,
    op: () => Promise<T>,
    stage?: FileStageHandle,
  ): Promise<Published<T>> {
    let barrier: CommitBarrier | undefined
    try {
      if (this.commitFailure) await this.dropUnreachableBlocks(this.commitFailure)
      const result = await this.withOpRollback(async () => {
        const applied = await op()
        if (durable && !applied.replayedDurable) barrier = await this.freezeWithRoom()
        return applied
      })
      if (stage) {
        stage.tailUsed = 0
        stage.closed = true
        this.activeStages.delete(stage.stageId)
      }
      if (barrier) {
        const { outcome } = barrier.epoch
        turn.complete = () => awaitEpochOutcome(this.syncHost(), outcome)
        if (this.room?.owed) await this.settlePublicationLoan(barrier)
      }
      // A replay can commit later writes too. Only the watch watermark covers that whole prefix.
      const receipt =
        barrier && !result.replayed
          ? barrier.receipt
          : {
              kind: "durable" as const,
              volume: this.volumeId,
              commit: result.replayedCommit ?? this.commitSequence,
              throughMutation: result.mutationSeq,
            }
      return { ...result, receipt }
    } catch (error) {
      this.rollbackIfFaulted()
      throw error
    }
  }

  /** Abort an uncommitted FileStage and release its stage record. */
  async abortFileStage(stage: FileStageHandle): Promise<void> {
    if (stage.closed) return
    this.assertAdmissible()
    await this.runOperation(() => {
      if (stage.closed) return Promise.resolve()
      this.assertWritable()
      return this.withOpRollback(() => cleanupFileStage(this.stageHost(), stage))
    })
  }

  /** Reconcile a durable operation receipt by volume-bound opId + argument fingerprint. */
  reconcile(opId: string, expectedFingerprint: Uint8Array): Promise<ReceiptRecord | undefined> {
    return this.reads.run(async () => {
      const receipts = this.committed.roots.receipts
      return reconcileOpReceipt(this.btree, receipts, opId, expectedFingerprint)
    })
  }

  /** A failed flush or commit barrier, or lost storage: nothing commits until the next mount. */
  get isFaulted(): boolean {
    this.syncDiskFault()
    return this.publicationFaulted
  }

  /** A commit failed without faulting the volume, and its writes wait in memory for another. */
  get awaitsRetry(): boolean {
    if (this.released || this.relinquished || this.isFaulted) return false
    return this.commitFailure !== undefined
  }

  get isReleased(): boolean {
    return this.released
  }

  /**
   * The volume let go of its storage for good, parked at shutdown or lost to another owner. What
   * it committed stays; work since then is dropped, as a crash after that commit would drop it,
   * and neither a release nor a collection or reclaim writes again.
   */
  relinquish(): void {
    this.relinquished = true
  }

  /**
   * Resolves once `release()` has closed the disk, whichever reference released it last, with
   * everything that failed: why writes the volume acknowledged may be unsaved, and why the disk
   * did not close cleanly. Unlike what `release()` rejects with, that covers a final commit skipped
   * because an earlier one had faulted, and leaves out work a relinquished volume dropped.
   */
  whenReleased(): Promise<readonly unknown[]> {
    return this.retirement.whenClosed()
  }

  whenLastCommitted(): Promise<readonly unknown[]> {
    return this.retirement.whenCommitted()
  }

  /**
   * Retire the volume. Mutations still dirty are committed first, so an acknowledged visible
   * write survives its last unmount; a failed final commit still closes the disk, then rejects.
   * Every caller joins the one retirement.
   */
  release(): Promise<void> {
    this.releasing ??= this.retire()
    return this.releasing
  }

  private retire(): Promise<void> {
    this.closing = true
    this.gcSchedule?.stop()
    return this.retirement.run()
  }

  private releaseHost(): VolumeReleaseHost {
    return {
      readOnly: () => this.readOnlyDriver,
      fault: () => {
        this.syncDiskFault()
        return this.publicationFaulted ? publicationFault(this.disk) : undefined
      },
      relinquished: () => this.relinquished,
      hasUnsavedWork: () => this.lostWork || this.hasUncommittedWork(),
      sync: () => this.sync(0n),
      settled: () => this.commitChain.catch(() => undefined).then(() => this.whenBarrierSettled()),
      retire: () => this.dropMemory(),
      closeDisk: () => this.disk.close(),
    }
  }

  private async dropMemory(): Promise<void> {
    this.released = true
    await this.commitChain.catch(() => undefined)
    this.activeStages.clear()
    this.pendingBlocks.clear()
    this.revisions.clear()
    this.dataCache.clear()
    this.inodeCache.clear()
    this.btree.clearCache()
  }

  /** Take note of a fault the disk latched. */
  private syncDiskFault(): void {
    if (this.disk.faulted && !this.publicationFaulted) this.noteFault()
  }

  /**
   * Nothing can be saved anymore. A read, an entry check or a landing root may find that with no turn
   * of the chain around it, so ask for one to take back what did not land.
   */
  private noteFault(): void {
    this.publicationFaulted = true
    this.faultRollbackPending = true
    void this.runSerializedCommit(() => this.settleFault())
  }

  /** Entry check for a new operation: also refuses operations once release has begun. */
  private assertAdmissible(): void {
    this.assertUnfaulted()
    if (this.closing) throw new VfsErrnoError(Errno.EIO, "Filesystem is closing")
    this.assertWritable()
  }

  /**
   * Resolves once the barrier in flight settles, whatever its outcome. Callers hold the chain, so
   * no other barrier can start meanwhile.
   */
  private async whenBarrierSettled(): Promise<void> {
    if (this.barrier) await this.barrier.epoch.outcome.catch(() => undefined)
  }

  /**
   * On the chain, before a turn that needs the durable root settled: GC and compaction trace
   * from the superblock slots, and operation receipts name the commit that will contain them.
   */
  private async settleBarrier(): Promise<void> {
    await this.whenBarrierSettled()
    this.rollbackIfFaulted()
    this.assertWritable()
  }

  private assertWritable(): void {
    this.assertSyncable()
    if (this.readOnlyDriver) throw new VfsErrnoError(Errno.EROFS, "Read-only filesystem")
  }

  private allocIncarnation(): bigint {
    const inc = this.nextIncarnation
    this.nextIncarnation++
    return inc
  }

  private async initAllocatorFromRoots(rootRecord: RootRecord): Promise<void> {
    await this.allocator.loadFromTrees(
      this.btree,
      rootRecord.roots.extents,
      rootRecord.roots.freeIntervals,
      rootRecord.roots.reservedIntervals,
      rootRecord.allocatedBlocks,
      rootRecord.highWaterMark,
    )
    for (const { extentId, allocatedBlocks } of this.allocator.listExtents())
      if (allocatedBlocks > 0) this.blocks.noteExtent(extentId)
    this.committed = this.captureSnapshot()
  }

  private gcHost(): DiskfsGcHost {
    return {
      disk: this.disk,
      btree: this.btree,
      allocator: this.allocator,
      activeSlot: () => this.activeSlot,
      workingRoots: () => this.roots,
      pendingBlocks: this.pendingBlocks,
      pinnedRevisions: { [Symbol.iterator]: () => this.revisions.pinned.values() },
      drainReads: () => this.reads.drain(),
      readRawBlock: (pbn) => this.readRawBlock(pbn),
      readRawBlockDirect: (pbn) => this.readRawBlockDirectFromDisk(pbn),
      markDirty: () => {
        this.dirty = true
      },
      isReclamationDisabled: () => this.reclamationDisabledLatched,
      setReclamationDisabled: (disabled) => {
        this.reclamationDisabledLatched = disabled
      },
      commitDurable: (opts) => this.commitCollection(opts),
      rotateFallbackSlot: async () => {
        this.dirty = true
        await this.commitCollection()
      },
      onExtentReclaimed: (extentId) => this.blocks.noteReclaimedExtent(extentId),
      syncDiskFault: () => this.syncDiskFault(),
    }
  }

  private compactionHost(): DiskfsCompactionHost {
    return {
      ...this.gcHost(),
      roots: this.roots,
      withOpRollback: (fn) => this.withOpRollback(fn),
      setExcludedAllocationExtents: (extents) => {
        this.blocks.excludedExtents = extents
      },
      allocateDataBlock: (bytes) => this.blocks.addData(bytes),
    }
  }

  private epochBlocksHost(): EpochBlocksHost {
    return {
      disk: this.disk,
      allocator: this.allocator,
      pending: this.pendingBlocks,
      maxBlocks: this.maxBlocks,
      blockLimit: () => this.full.blockLimit(this.inRecovery, this.inCommit),
      siteIsFull: () => this.room?.siteIsFull === true,
      nextIncarnation: () => this.allocIncarnation(),
      isPrivatePage: (pbn) =>
        !this.inCommit && !this.revisions.blockBacked && this.view.canRewrite(pbn),
      noteOpPage: (pbn) => this.view.noteOpPage(pbn),
      noteRewrite: (pbn) => this.view.rewriting(pbn),
      dropCached: (pbn) => void this.dataCache.delete(pbn),
      cacheWritten: (pbn, bytes) => this.cacheDataBlock(pbn, bytes),
      syncDiskFault: () => this.syncDiskFault(),
    }
  }

  /** Restore allocator state without returning blocks still referenced by revision leases. */
  private restoreAllocator(snapshot: AllocatorSnapshot): void {
    const pinned = this.revisions.restoreOptions(this.blocks.uncommitted)
    const preserveHighWater = this.publicationFaulted || pinned.preserveHighWater
    this.allocator.restoreSnapshot(snapshot, { ...pinned, preserveHighWater })
  }

  private captureSnapshot(): CommittedSnapshot {
    return {
      activeSlot: this.activeSlot,
      commitSequence: this.commitSequence,
      nextIno: this.nextIno,
      nextIncarnation: this.nextIncarnation,
      mutationSeq: this.mutationSeq,
      ownerEpoch: this.ownerEpoch,
      allocator: this.allocator.captureSnapshot(),
      roots: cloneRoots(this.roots),
      openOrphanCount: this.openOrphanCount,
      persistedStageCount: this.persistedStageCount,
    }
  }

  private rollbackToCommitted(): void {
    this.syncDiskFault()
    const snap = this.committed
    this.discardWorkingEpoch()
    this.activeSlot = snap.activeSlot
    this.commitSequence = snap.commitSequence
    this.nextIno = snap.nextIno
    this.nextIncarnation = snap.nextIncarnation
    this.mutationSeq = snap.mutationSeq
    this.ownerEpoch = snap.ownerEpoch
    this.restoreAllocator(snap.allocator)
    if (!this.revisions.blockBacked) this.blocks.forgetAll()
    this.roots = cloneRoots(snap.roots)
    this.openOrphanCount = snap.openOrphanCount
    this.persistedStageCount = snap.persistedStageCount
    // Invalidate live stages whose uncommitted creation/appends just rolled back!
    for (const [id, st] of Array.from(this.activeStages)) {
      if (!st.dirtySinceCommit) continue
      st.closed = true
      this.activeStages.delete(id)
    }
    this.pendingBlocks.clear()
    this.dataCache.clear()
    this.inodeCache.clear()
    this.btree.clearCache()
    this.dirty = false
    this.commitFailure = undefined
    for (const listener of this.rollbackListeners) {
      try {
        listener()
      } catch {
        // Keep delivering rollback fences to all observers.
      }
    }
  }

  onRollback(listener: () => void): () => void {
    this.rollbackListeners.add(listener)
    return () => {
      this.rollbackListeners.delete(listener)
    }
  }

  private nextContentVersion(current = 0n): bigint {
    return mintOpenVersion(this.openContentCounter, current)
  }

  private nextMetadataVersion(current = 0n): bigint {
    return mintOpenVersion(this.openMetadataCounter, current)
  }

  /**
   * Every epoch that has not landed is discarded: syncs that need it fail, and a failed frozen
   * epoch's allocations return to rollback ownership.
   */
  private discardWorkingEpoch(): void {
    this.working.reject(
      this.disk.loss ??
        new VfsErrnoError(Errno.EIO, "Commit failed; the writes this sync covers rolled back"),
    )
    this.working.retire()
    this.working = openEpoch()
    this.blocks.unfreeze()
  }

  /**
   * After any fault: return to the last durable state, as a failed in-chain commit always did.
   * Open stages can never commit on this faulted volume.
   */
  private rollbackIfFaulted(): void {
    if (!this.faultRollbackPending) return
    this.faultRollbackPending = false
    this.lostWork ||= this.hasUncommittedWork()
    this.rollbackToCommitted()
    for (const stage of this.activeStages.values()) stage.closed = true
    this.activeStages.clear()
  }

  /** On the chain, after a fault such as a lost disk: nothing that did not land stays readable. */
  private async settleFault(): Promise<void> {
    // A reserve query can break the disk before the operation's savepoint exists.
    this.syncDiskFault()
    if (!this.faultRollbackPending) return
    if (this.barrier) await this.whenBarrierSettled()
    this.rollbackIfFaulted()
  }

  private async runCrashRecovery(): Promise<void> {
    this.inRecovery = true
    try {
      this.ownerEpoch++
      const res = await sweepRecoveryTrees(this.btree, this.roots, this.ownerEpoch, async (ino) => {
        await reclaimDetachedSubtreeIfDir(this.stageHost(), ino)
      })
      this.openOrphanCount = res.remainingOrphans
      this.persistedStageCount = res.remainingStages
      if (res.cleaned) {
        this.dirty = true
        await this.commitInternal()
      } else {
        this.committed = this.captureSnapshot()
      }
      await resumeReclaimingExtents(this.gcHost())
    } finally {
      this.inRecovery = false
    }
  }

  private async withOpRollback<T>(fn: () => Promise<T>, mayFree = true): Promise<T> {
    const savedRoots = cloneRoots(this.roots)
    const savedNextIno = this.nextIno
    const savedNextInc = this.nextIncarnation
    const savedMutSeq = this.mutationSeq
    this.allocator.beginSavepoint()
    const savedDirty = this.dirty
    const savedFailure = this.commitFailure
    const savedFreed = this.full.freedBytes
    const savedOrphanCount = this.openOrphanCount
    const savedStageCount = this.persistedStageCount
    const prevUndo = this.blocks.undo
    const undo = openOpUndo()
    this.blocks.undo = undo
    const outermost = !prevUndo
    if (outermost) this.view.beginOp()
    let published = false
    try {
      const result = await fn()
      this.allocator.commitSavepoint()
      mergeNestedUndo(prevUndo, undo)
      published = outermost
      if (outermost && mayFree) this.commitFailure?.noteChange()
      return result
    } catch (err) {
      this.syncDiskFault()
      this.roots = savedRoots
      this.nextIno = savedNextIno
      this.nextIncarnation = savedNextInc
      this.mutationSeq = savedMutSeq
      // Nothing else saw this operation's blocks: every revision was pinned before it began.
      this.blocks.forget(undo.newPbns)
      this.allocator.rollbackSavepoint()
      this.dirty = savedDirty
      this.commitFailure = savedFailure
      this.full.freedBytes = savedFreed
      this.openOrphanCount = savedOrphanCount
      this.persistedStageCount = savedStageCount
      revertPendingBlockUndo(this.pendingBlocks, this.btree, undo)
      // The outermost op's overlay goes with `endOp`; reads never saw it.
      if (!outermost) this.inodeCache.forgetOpWrites()
      throw err
    } finally {
      this.blocks.undo = prevUndo
      if (outermost) this.view.endOp(published)
    }
  }

  /** A turn on the chain that changes the volume. */
  private runOperation<T>(operation: () => Promise<T>): Promise<T> {
    return this.runSerializedCommit(async () => {
      if (this.room?.owesCollection) {
        await this.room.settleEarlier()
        this.assertUnfaulted()
      }
      return operation()
    })
  }

  private async runSerializedCommit<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.commitChain.then(fn, fn)
    const settle = () => this.gcSchedule?.runDue()
    // Runs ahead of the caller's own handler, so it reads nothing a fault took back, unless a root
    // is still being published: what it holds stays readable until that barrier settles.
    const settleFailure = () => this.settleFault().then(settle)
    this.commitChain = res.then(settle, settleFailure)
    return res
  }

  /** Check whether an extent ID is recorded in the committed extents B+tree. */
  hasRecordedExtent(extentId: number): Promise<boolean> {
    return this.reads.run(async () => {
      const key = encodeU64Key(KeyTag.EXTENT, BigInt(extentId))
      return (await this.btree.get(this.committed.roots.extents, key)) !== undefined
    })
  }

  /**
   * Fully awaited commit for callers that must not let mutations interleave with publication (GC,
   * compaction, slot rotation, recovery, durable publication APIs). Runs on the commit chain.
   */
  private async commitInternal(options?: CommitOptions): Promise<void> {
    await this.whenBarrierSettled()
    this.rollbackIfFaulted()
    if (this.publicationFaulted) {
      throw publicationFault(this.disk)
    }
    const barrier = await this.startCommit(options)
    try {
      await barrier.epoch.outcome
    } catch (err) {
      this.rollbackIfFaulted()
      throw err
    }
  }

  /** Repay before the next mutation. A disk fault here cannot revoke the root that just landed. */
  private async settlePublicationLoan(barrier: CommitBarrier): Promise<void> {
    await barrier.epoch.outcome
    try {
      await this.room?.settle()
    } catch (error) {
      if (!this.disk.faulted) throw error
      await this.settleFault()
    }
  }

  /** On the chain, outside any operation and with no barrier in flight. */
  private async startCommit(options?: CommitOptions): Promise<CommitBarrier> {
    try {
      const barrier = await this.freezeWithRoom(options, async () => {
        if (this.commitFailure) await this.dropUnreachableBlocks(this.commitFailure)
      })
      if (this.room?.owed) {
        await barrier.epoch.outcome
        await this.room.settle()
      }
      return barrier
    } catch (error) {
      this.rollbackIfFaulted()
      throw error
    }
  }

  /**
   * A collection's commit carries only the collector's changes. One that fails returns to the
   * durable state those started from, and the next collection works them out again.
   */
  private async commitCollection(options?: CommitOptions): Promise<void> {
    try {
      await this.commitInternal({ ...options, collection: true })
    } catch (error) {
      if (!this.publicationFaulted) this.rollbackToCommitted()
      throw error
    }
  }

  /**
   * Reuse pending blocks the working tree and revisions no longer need. A failed commit has
   * already settled its predecessor. Otherwise wait for any frozen prefix before tracing, so
   * its blocks cannot be released by the pending-block scan.
   */
  private async dropUnreachableBlocks(failure?: FailedCommit): Promise<number> {
    if (!failure) await this.settleBarrier()
    return dropWaitingBlocks(
      {
        btree: this.btree,
        roots: this.roots,
        pendingBlocks: this.pendingBlocks,
        revisions: this.revisions,
        blocks: this.blocks,
        reads: this.reads,
        view: this.view,
        withRollback: (move) => this.withOpRollback(move, false),
      },
      failure,
      this.room?.siteIsFull,
    )
  }

  /** On the chain: freeze the epoch, also with room held back for that. Each attempt is `prepare`d. */
  private freezeWithRoom(
    options?: CommitOptions,
    prepare?: () => Promise<void>,
  ): Promise<CommitBarrier> {
    const attempt = async (checked: boolean) => {
      await prepare?.()
      return this.freezeCommit(options, checked)
    }
    if (!this.room) return attempt(false)
    return options?.collection ? this.room.commitCollection(attempt) : this.room.commit(attempt)
  }

  /**
   * On the commit chain: serialize allocator trees and the root, write the blocks the barrier does
   * not carry, and freeze the epoch. The returned barrier runs off the chain.
   *
   * No durable root names any block written here, so a failure, such as no space left, costs
   * nothing: it undoes the commit's own changes and leaves the epoch uncommitted in memory, for the
   * next commit to write again. Every sync runs its own attempt until one lands, so each hears why
   * its writes are not saved. FreeBSD's buffer cache keeps a block whose write failed dirty the
   * same way. Only a disk that faulted cannot try again; the volume then rolls back.
   */
  private async freezeCommit(
    options: CommitOptions | undefined,
    checked: boolean,
  ): Promise<CommitBarrier> {
    this.inCommit = true
    try {
      if (checked) await this.room?.requireRoom()
      const root = await this.withOpRollback(() => this.writeEpoch(options))
      this.room?.noteBorrowed(root.borrowedBlocks)
      this.commitFailure = undefined
      return this.freezeEpoch(root, options)
    } catch (error) {
      const waits = this.dirty && !this.publicationFaulted
      if (waits) this.commitFailure = new FailedCommit(error, this.pendingBlocks.size)
      throw error
    } finally {
      this.inCommit = false
    }
  }

  private async writeEpoch(options: CommitOptions | undefined): Promise<DiskfsCommitRoot> {
    const rootInc = this.allocIncarnation()
    const serialized = await this.allocator.prepareAndSerializeCommit({
      btree: this.btree,
      existingExtentsRoot: this.roots.extents,
      existingFreeRoot: this.roots.freeIntervals,
      excludeExtents: this.blocks.excludedExtents,
      reuseFirst: this.room?.siteIsFull === true,
      maxBlocks: this.maxBlocks,
      pendingGcFree: options?.pendingGcFree,
    })
    this.roots.extents = serialized.extents
    this.roots.freeIntervals = serialized.freeIntervals
    this.roots.reservedIntervals = serialized.reservedIntervals
    const rootPbn = serialized.rootPbn
    const root = encodeDiskfsCommitRoot({
      uuid: this.uuid,
      rootPbn,
      rootIncarnation: rootInc,
      activeSlot: this.activeSlot,
      commitSequence: this.commitSequence,
      nextIno: this.nextIno,
      nextIncarnation: this.nextIncarnation,
      mutationSeq: this.mutationSeq,
      ownerEpoch: this.ownerEpoch,
      allocatedBlocks: this.allocator.currentAllocatedBlocks,
      highWaterMark: this.allocator.currentHighWaterMark,
      roots: this.roots,
      borrowedBlocks: this.room?.borrowedAfter(options?.pendingGcFree !== undefined) ?? 0,
    })
    this.blocks.place(rootPbn, root.rootPage)
    await this.blocks.write()
    return root
  }

  private freezeEpoch(root: DiskfsCommitRoot, options: CommitOptions | undefined): CommitBarrier {
    // Blocks a stage spill already wrote this epoch stop being rollback-owned only when it lands.
    this.blocks.freeze()
    // A GC commit holds the chain through its barrier and snapshots once its frees apply.
    const snapshot: CommittedSnapshot | undefined = options?.pendingGcFree?.length
      ? undefined
      : {
          ...this.captureSnapshot(),
          activeSlot: root.targetSlot,
          commitSequence: root.nextSequence,
        }
    this.dirty = false
    for (const st of this.activeStages.values()) st.dirtySinceCommit = false
    const barrier: CommitBarrier = {
      epoch: this.working,
      receipt: {
        kind: "durable",
        volume: this.volumeId,
        commit: root.nextSequence,
        throughMutation: this.mutationSeq,
      },
    }
    this.working = openEpoch()
    this.barrier = barrier
    barrier.epoch.retire()
    void this.landBarrier(root, barrier, snapshot, options)
    return barrier
  }

  /** Off the chain: cross the root barrier, then make the frozen prefix the durable state. */
  private async landBarrier(
    root: DiskfsCommitRoot,
    barrier: CommitBarrier,
    snapshot: CommittedSnapshot | undefined,
    options: CommitOptions | undefined,
  ): Promise<void> {
    try {
      await publishDiskfsCommitRootBarrier(this.disk, this.commitSequence, root)
    } catch (err) {
      this.noteFault()
      this.lostWork = true
      this.barrier = undefined
      barrier.epoch.reject(err)
      return
    }
    this.blocks.landed()
    this.activeSlot = root.targetSlot
    this.commitSequence = root.nextSequence
    if (snapshot) {
      this.committed = snapshot
    } else {
      // A GC commit holds the chain through its barrier, so its frees apply with nothing between.
      this.allocator.applyCommittedGcFree(options?.pendingGcFree ?? [])
      this.committed = this.captureSnapshot()
    }
    this.barrier = undefined
    barrier.epoch.resolve(barrier.receipt)
    this.gcSchedule?.noteLandedCommit()
  }

  private readRawBlock(
    pbn: bigint,
    pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
  ): Promise<Uint8Array> {
    return readDiskRawBlock(this.readHelperHost(), pbn, pinnedPending)
  }

  private readHelperHost(): DiskReadHelperHost {
    return this.readHost
  }

  private readRawBlockDirectFromDisk(pbn: bigint): Promise<Uint8Array> {
    return readDiskRawBlockDirect(this.disk, pbn, () => this.syncDiskFault())
  }

  private cacheDataBlock(pbn: bigint, bytes: Uint8Array): void {
    cacheDiskDataBlock(this.readHelperHost(), pbn, bytes)
  }

  private readDataBlock(
    ref: PhysicalRef,
    pinnedPending?: ReadonlyMap<bigint, Uint8Array>,
  ): Promise<Uint8Array> {
    return readDiskDataBlock(this.readHelperHost(), ref, pinnedPending)
  }

  private async putInode(node: DiskInode): Promise<void> {
    const previous = this.inodeCache.peek(node.ino)
    this.gcSchedule?.noteDroppedBlocks(previous, node.blocks)
    this.full.noteChanged(previous, node)
    this.roots.inodes = await this.btree.put(
      this.roots.inodes,
      encodeU64Key(KeyTag.INODE, node.ino),
      encodeInode(node),
    )
    this.inodeCache.remember(node)
  }

  /** The op's own copy of an inode, from the working tree. */
  private async requireInode(ino: InodeId): Promise<DiskInode> {
    const node = await this.inodeCache.loadWorking(this.btree, this.roots.inodes, ino)
    if (!node) throw new VfsErrnoError(Errno.ENOENT, "Inode does not exist")
    return { ...node }
  }

  private async requireDirectory(ino: InodeId): Promise<DiskInode> {
    const node = await this.requireInode(ino)
    if (node.kind !== NodeKinds.DIRECTORY) throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
    return node
  }

  private assertFullEntryVersion(
    parentIno: InodeId,
    existingRaw: Uint8Array | undefined,
    expected: EntryVersion,
  ): Promise<void> {
    return assertDiskFullEntryVersion(
      parentIno,
      existingRaw,
      expected,
      (ino) => this.requireInode(ino),
      this.versions.record,
      this.versions.entryVersion,
    )
  }

  private dirEntryHost(): DiskDirEntryHost {
    return {
      btree: this.btree,
      roots: this.roots,
      rootInode: this.rootInode,
      ownerEpoch: this.ownerEpoch,
      allocIncarnation: () => this.allocIncarnation(),
      nextMetadataVersion: (prev) => this.nextMetadataVersion(prev),
      putInode: (node) => this.putInode(node),
      requireInode: (ino) => this.requireInode(ino),
      isHeld: (ino) => this.isHeld(ino),
      stageHost: () => this.stageHost(),
      recordOpenOrphan: (ino) => {
        this.openOrphanCount++
        this.scheduleOrphanReclaim(ino)
      },
      noteUnlinked: (child, parent) => this.openInodes.noteUnlinked(child, parent),
    }
  }

  /** Directory entry edits shared by mutations and stage commits, each on the current roots. */
  private dirEntryOps() {
    return createDiskDirEntryOps(() => this.dirEntryHost())
  }

  private async reclaimOpenOrphanIfDead(ino: InodeId): Promise<void> {
    if (!(await reclaimDiskOpenOrphanIfDead(this.btree, this.roots, () => this.stageHost(), ino)))
      return
    if (this.openOrphanCount > 0) this.openOrphanCount--
    this.dirty = true
  }

  private async deleteInodeAndBlocks(ino: InodeId): Promise<void> {
    const previous = this.inodeCache.peek(ino)
    this.gcSchedule?.noteDroppedBlocks(previous, 0n)
    this.full.noteDeleted(previous)
    await deleteDiskInodeAndBlocks(this.btree, this.roots, ino)
    this.inodeCache.delete(ino)
  }
}
