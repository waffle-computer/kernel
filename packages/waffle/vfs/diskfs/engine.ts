import type { ArchiveMetadata } from "../archive/format.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { TmpfsDriver } from "../tmpfs.js"
import {
  MutationKind,
  BLOCK_SIZE,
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
import {
  DiskfsAllocator,
  type AllocatorRestoreOptions,
  type AllocatorSnapshot,
} from "./allocator.js"
import { CowBTree, type BTreeStorage } from "./btree.js"
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  decodeDirEntry,
  digestToHex,
  diskVersionTokens,
  type DiskVersionTokens,
  encodeInode,
  type DiskInode,
  type ExtentLocalityGroup,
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
import { diskfsEffectiveBlockLimit } from "./block-budget.js"
import {
  encodeDiskfsCommitRoot,
  openEpoch,
  publishDiskfsCommitRootBarrier,
  runDiskfsSync,
  type CommitBarrier,
  type CommittedSnapshot,
  type DiskfsCommitRoot,
  type DiskfsSyncHost,
} from "./commit-root.js"
import { crc32 } from "./crc32.js"
import { publicationFault, type ExtentDisk, type ExtentWriteBatchItem } from "./disk.js"
import { BLOCKS_PER_EXTENT, bytesToUuid, type PhysicalRef } from "./format.js"
import {
  resumeReclaimingExtents,
  reachablePendingBlocks,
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
  compareWriteItems,
  publicCommitMeta,
  replaysDurableReceipt,
  reclaimDetachedSubtreeIfDir,
  restoreDiskfsArchiveMetadata,
  type DiskfsPublicCommitMeta,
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
  sortedPendingWriteItems,
  warmDiskMetadataTrees,
  writeDiskItems,
  type CachedDataBlock,
  type DiskDirEntryHost,
  type DiskReadHelperHost,
} from "./read-helpers.js"
import {
  PendingBlockStore,
  collectPinnedPendingPbns,
  createOpenVersionCounter,
  hasActiveDiskRevision,
  minPinnedAllocation,
  mintOpenVersion,
  pinDiskRevision,
  readPinnedRevisionPages,
  type PinnedDiskRevision,
  RevisionReadHolds,
} from "./revision-pins.js"
import { cloneRoots, type DiskfsRoots, type RootRecord } from "./root-record.js"
import {
  appendToFileStageAtomically,
  cleanupFileStage,
  commitDiskFileStage,
  createFileStage,
  reconcileOpReceipt,
  sweepRecoveryTrees,
  type DiskfsStageCommitHost,
  type DiskfsStageCommitResult,
  type DiskfsStageHost,
  type FileStageHandle,
  type StageCommitOptions,
} from "./stages.js"
import { FailedCommit } from "./failed-commit.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { mergeNestedUndo, revertPendingBlockUndo, type OpUndoLog } from "./op-undo.js"
import { allocateDeviceId } from "../device-ids.js"
import { throwFailures } from "../shared/failures.js"

export type { FileStageHandle } from "./stages.js"

const DEFAULT_MAX_BLOCKS = BigInt(256 * BLOCKS_PER_EXTENT) // 2 GiB cap in Storage 1A
const DEFAULT_NODE_CACHE_LIMIT = 2048
const DEFAULT_DATA_CACHE_LIMIT = 4096

/** How a release's final commit ended: why it failed, and why writes may be unsaved. */
interface FinalCommit {
  readonly failed: readonly unknown[]
  readonly unsaved: readonly unknown[]
}

const COMMITTED: FinalCommit = { failed: [], unsaved: [] }

interface CommitOptions {
  readonly pendingGcFree?: readonly FreeIntervalRecord[]
}

/** Operations a full volume still takes: they free space once a commit lands, or need next to none. */
const FREEING_MUTATIONS: ReadonlySet<PreparedMutation["kind"]> = new Set([
  MutationKind.UNLINK,
  MutationKind.RMDIR,
  MutationKind.RENAME,
  MutationKind.TRUNCATE,
])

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
  private readonly rollbackListeners = new Set<() => void>()
  private readonly openContentCounter = createOpenVersionCounter()
  private readonly openMetadataCounter = createOpenVersionCounter()
  private readonly btree: CowBTree
  private readonly allocator = new DiskfsAllocator()
  private readonly dataCache = new Map<bigint, CachedDataBlock>()
  private readonly inodeCache = new DiskInodeCache()
  private readonly dataCacheLimit: number
  private readonly pendingBlocks = new PendingBlockStore()
  /** Active block-backed revisions (inline revisions hold copied bytes and need no tree/block pin). */
  private blockBackedRevisionCount = 0
  /**
   * Pending blocks of the epoch whose barrier is in flight. They stay readable in `pendingBlocks`
   * until the barrier lands, and are never rewritten or spilled meanwhile.
   */
  private readonly frozenPbns = new Set<bigint>()
  /** Every block the in-flight epoch allocated, including ones a stage spill already wrote. */
  private frozenAllocatedPbns = new Set<bigint>()
  /** At most one root barrier is in flight; roots publish strictly in sequence. */
  private barrier: CommitBarrier | undefined
  /** A barrier failed after mutations ran on top of its prefix; the next chain turn rolls back. */
  private faultRollbackPending = false
  private working = openEpoch()
  /** Set when release starts: new operations are refused so the final flush covers every ack. */
  private closing = false
  /** Every PBN allocated in the current uncommitted epoch (protects flushed-to-disk RevisionReader pins on rollback). */
  private epochAllocatedPbns = new Set<bigint>()
  /** Extents physically created on disk (never removed on rollback). */
  private readonly provisionedExtents = new Set<number>()
  private readonly openRefs = new Map<InodeId, number>()
  /** Former parents of removed directories that are still open, for `..` (Linux keeps d_parent). */
  private readonly removedDirParents = new Map<InodeId, InodeId>()
  private readonly revisions = new Map<bigint, PinnedDiskRevision>()
  private readonly activeStages = new Map<bigint, FileStageHandle>()
  private opUndo: OpUndoLog | undefined
  private excludedAllocationExtents: ReadonlySet<number> | undefined
  private reclamationDisabledLatched = false
  private readonly gcSchedule: DiskfsGcSchedule | undefined
  /** Reads holding working roots across awaits; a collection waits for those in flight. */
  private readonly reads = new ReadEpochs()
  private readonly revisionReads = new RevisionReadHolds((token) => this.dropRevision(token))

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
  private nextRevisionToken = 1n
  private dirty = false
  private publicationFaulted = false
  /** Why the last commit found no room, while what it left uncommitted waits for one that lands. */
  private commitFailure: FailedCommit | undefined
  private released = false
  /** Set by `relinquish()`: the volume will not write again. */
  private relinquished = false
  private committed!: CommittedSnapshot
  private commitChain: Promise<void> = Promise.resolve()
  private releasing: Promise<void> | undefined
  private readonly retirement = Promise.withResolvers<readonly unknown[]>()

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
    this.dataCacheLimit = options.dataCacheLimit ?? DEFAULT_DATA_CACHE_LIMIT

    this.activeSlot = activeSlot
    this.commitSequence = commitSequence
    this.nextIno = rootRecord.nextIno
    this.nextIncarnation = rootRecord.nextIncarnation
    this.mutationSeq = rootRecord.mutationSeq
    this.ownerEpoch = rootRecord.ownerEpoch
    this.roots = cloneRoots(rootRecord.roots)

    const storage: BTreeStorage = {
      readNode: (ref) => this.readRawBlock(ref.pbn),
      readNodeDirect: (ref) => this.readRawBlockDirectFromDisk(ref.pbn),
      allocateAndWriteNode: (bytes, incarnation, precomputedCrc) =>
        this.allocateBlock(bytes, incarnation, precomputedCrc),
      canUpdateNodeInPlace: (pbn) => this.canUpdatePendingNodeInPlace(pbn),
      updateNodeInPlace: (pbn, bytes, incarnation, crc) =>
        this.updatePendingNodeInPlace(pbn, bytes, incarnation, crc),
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
      this.gcSchedule = new DiskfsGcSchedule(this.gcScheduleHost(), options.autoGc)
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

  get freeBlockCount(): bigint {
    return this.allocator.freeBlockCount
  }

  get reservedMetadataBlockCount(): number {
    return this.allocator.reservedMetadataCount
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
        await runBoundedTracingGc(host, { reclaimEmptyExtents })
      },
      wake: () => void this.runSerializedCommit(() => Promise.resolve()),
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
    return this.revisionReads.run(revision.revisionToken, () =>
      readPinnedRevisionPages(this.revisions, revision, startPage, pageCount, (ref, pinned) =>
        this.readDataBlock(ref, pinned),
      ),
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
    return this.runSerializedCommit(async () => {
      if (!FREEING_MUTATIONS.has(tx.kind)) await this.admitGrowth()
      try {
        return await this.applyMutation(tx)
      } catch (error) {
        if (!(await this.gcSchedule?.collectBeforeRetry(error))) throw error
      }
      return this.applyMutation(tx)
    })
  }

  /**
   * On the chain, before an operation that adds to the volume: while a failed commit's work waits
   * in memory, commit it first or fail with the cause. What waits then stops growing, and the
   * writer hears why. Operations that free space pass, so a program can make room.
   */
  private async admitGrowth(): Promise<void> {
    if (!this.commitFailure || !this.hasUncommittedWork()) return
    if (!this.commitFailure.retryDueForWrite()) throw this.commitFailure.cause
    await this.commitInternal()
  }

  private applyMutation(tx: PreparedMutation): Promise<AppliedMutation> {
    const apply = () => {
      this.assertWritable()
      return this.withOpRollback(() => applyDiskfsMutation(this.mutationHost(), tx))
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
      allocateDataBlock: (bytes, owned) => this.allocateDataBlock(bytes, owned),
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
      rollbackIfFaulted: () => this.rollbackIfFaulted(),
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
      const token = this.nextRevisionToken++
      const fileIdentity = this.versions.fileIdentity(node)
      const contentVersion = this.versions.contentVersion(node.contentVersion)
      const metadataVersion = this.versions.metadataVersion(node.metadataVersion)
      const pinned = pinDiskRevision({
        node,
        contentVersion,
        fileBlocksRoot: this.roots.fileBlocks,
        pinPendingBlocks: () => this.pendingBlocks.pinSnapshot(),
        liveTree: this.btree,
        minAllocatedBlocks: this.allocator.currentAllocatedBlocks,
        minHighWaterMark: this.allocator.currentHighWaterMark,
        readRawBlock: (pbn, pinnedPending) => this.readRawBlock(pbn, pinnedPending),
      })
      this.revisions.set(token, pinned)
      if (pinned.btree !== undefined) this.blockBackedRevisionCount++
      const verifiedDigest = node.verifiedDigest ? digestToHex(node.verifiedDigest) : undefined
      return {
        inode: node.ino,
        fileIdentity,
        contentVersion,
        metadataVersion,
        size: node.size,
        revisionToken: token,
        ...(verifiedDigest ? { verifiedDigest } : {}),
      }
    })
  }

  releaseRevision(revision: ContentRoot): void {
    const token = revision.revisionToken
    if (this.revisions.has(token)) this.revisionReads.release(token)
  }

  private dropRevision(token: bigint): void {
    const pinned = this.revisions.get(token)
    if (!pinned) return
    this.revisions.delete(token)
    if (pinned.btree !== undefined) this.blockBackedRevisionCount--
    this.pendingBlocks.releaseSnapshot(pinned.pinnedPending)
    this.scheduleOrphanReclaim(pinned.inode)
  }

  private hasActiveRevision(inode: InodeId): boolean {
    return hasActiveDiskRevision(this.revisions, inode)
  }

  retainOpen(inode: InodeId): void {
    this.openRefs.set(inode, (this.openRefs.get(inode) ?? 0) + 1)
  }

  tryRetainOpen(inode: InodeId): boolean {
    if (this.view.isClaimed(inode)) return false
    this.retainOpen(inode)
    return true
  }

  releaseOpen(inode: InodeId): void {
    const next = (this.openRefs.get(inode) ?? 0) - 1
    if (next > 0) {
      this.openRefs.set(inode, next)
      return
    }
    this.openRefs.delete(inode)
    this.removedDirParents.delete(inode)
    this.scheduleOrphanReclaim(inode)
  }

  /** True when an open orphan for `inode` may be reclaimed: no pins, opens, or volume faults. */
  private canReclaimOrphan(inode: InodeId): boolean {
    return (
      this.openOrphanCount > 0 &&
      !this.readOnlyDriver &&
      !this.released &&
      !this.publicationFaulted &&
      (this.openRefs.get(inode) ?? 0) === 0 &&
      !this.hasActiveRevision(inode)
    )
  }

  /** Reclaim an unlinked inode after its last open handle or revision lease goes away. */
  private scheduleOrphanReclaim(inode: InodeId): void {
    // Release refuses new work; a reclaim admitted earlier still runs before its final sync.
    if (this.closing || this.relinquished || !this.canReclaimOrphan(inode)) return
    void this.runSerializedCommit(async () => {
      if (!this.canReclaimOrphan(inode)) return
      await this.withOpRollback(() => this.reclaimOpenOrphanIfDead(inode))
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
    return this.removedDirParents.get(inode)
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
      volumeId: this.volumeId,
      btree: this.btree,
      roots: this.roots,
      committedReceiptsRoot: this.committed.roots.receipts,
      activeStages: this.activeStages,
      ownerEpoch: this.ownerEpoch,
      commitSequence: this.commitSequence,
      mutationSeq: this.mutationSeq,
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
      beginReclaiming: (ino) =>
        !this.openRefs.has(ino) && !this.hasActiveRevision(ino) && this.view.claim(ino),
      endReclaiming: (ino) => this.view.releaseClaim(ino),
      deleteInodeAndBlocks: (ino) => this.deleteInodeAndBlocks(ino),
      allocateDataBlock: (bytes) => this.allocateDataBlock(bytes),
      flushPendingBlocksToDiskOnly: () => this.flushPendingBlocksToDiskOnly(),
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
    return this.runSerializedCommit(async () => {
      this.assertWritable()
      await this.admitGrowth()
      return this.withOpRollback(() => createFileStage(this.stageHost(), options))
    })
  }

  /** Stream bytes into an active FileStage, flushing completed 4 KiB blocks directly to disk. */
  async appendFileStage(stage: FileStageHandle, chunk: Uint8Array): Promise<void> {
    this.assertAdmissible()
    await this.runSerializedCommit(async () => {
      this.assertWritable()
      await this.admitGrowth()
      return this.withOpRollback(() => appendToFileStageAtomically(this.stageHost(), stage, chunk))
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
    options: StageCommitOptions & { readonly durable?: boolean } = {},
  ): Promise<DiskfsStageCommitResult> {
    this.assertAdmissible()
    return this.runSerializedCommit(async () => {
      await this.settleBarrier()
      if (options.durable === false) await this.admitGrowth()
      return commitDiskFileStage(this.stageCommitHost(), stage, parentIno, name, options)
    })
  }

  private stageCommitHost(): DiskfsStageCommitHost {
    return {
      stages: this.stageHost(),
      withOpRollback: (fn) => this.withOpRollback(fn),
      tryGetInodeRecord: async (ino) => {
        const node = await this.inodeCache.loadWorking(this.btree, this.roots.inodes, ino)
        return node && this.versions.record(node)
      },
      applyOp: (durable, op) => this.applyPublicOp(op, () => durable),
      mutationSeq: () => this.mutationSeq,
    }
  }

  /** Internal owner-authorized archive metadata/seal restoration (§16.2). */
  async restoreArchiveMetadata(ino: InodeId, meta: ArchiveMetadata): Promise<void> {
    this.assertAdmissible()
    await this.runSerializedCommit(() => {
      this.assertWritable()
      return this.withOpRollback(() => restoreDiskfsArchiveMetadata(this.stageHost(), ino, meta))
    })
  }

  /** Atomically replace an existing file's content from a finished FileStage via CoW B+tree re-keying. */
  replaceContentFromStage(
    stage: FileStageHandle,
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsReplaceContentOptions,
  ): Promise<DiskfsPublicOpResult & DiskfsPublicCommitMeta> {
    return this.runDiskfsPublicOp(
      options.durable !== false,
      () => {
        if (stage.closed || !this.activeStages.has(stage.stageId)) {
          throw new VfsErrnoError(Errno.EBADF, "FileStage is closed")
        }
        return applyDiskfsReplaceContent(this.stageHost(), stage, parentIno, name, options)
      },
      () => {
        stage.tailUsed = 0
        stage.closed = true
        this.activeStages.delete(stage.stageId)
      },
    )
  }

  /** Atomically replace a symlink entry and persist a durable opId receipt. */
  replaceSymlinkWithReceipt(
    parentIno: InodeId,
    name: Uint8Array,
    targetBytes: Uint8Array,
    options: DiskfsReplaceSymlinkOptions,
  ): Promise<DiskfsPublicOpResult & DiskfsPublicCommitMeta> {
    return this.runDiskfsPublicOp(options.durable !== false, () =>
      applyDiskfsReplaceSymlinkWithReceipt(this.stageHost(), parentIno, name, targetBytes, options),
    )
  }

  /** Atomically publish a sealed directory tree into `(parentIno, name)` with durable opId receipt. */
  publishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    source: TmpfsDriver,
    options: DiskfsPublishTreeOptions,
  ): Promise<DiskfsPublicOpResult & DiskfsPublicCommitMeta> {
    return this.runDiskfsPublicOp(options.durable !== false, () =>
      applyDiskfsPublishSealedTree(this.stageHost(), parentIno, name, source, options),
    )
  }

  /** Atomically retire a published `treeSealed` directory with durable `detached-tree` receipt. */
  unpublishSealedTree(
    parentIno: InodeId,
    name: Uint8Array,
    options: DiskfsUnpublishTreeOptions,
  ): Promise<
    {
      readonly mutationSeq: bigint
      readonly targetIno: InodeId
      readonly removed: EntryVersion
    } & DiskfsPublicCommitMeta
  > {
    return this.runDiskfsPublicOp(true, () =>
      applyDiskfsUnpublishSealedTree(this.stageHost(), parentIno, name, options),
    )
  }

  private runDiskfsPublicOp<T extends { readonly mutationSeq: bigint }>(
    durable: boolean,
    fn: () => Promise<T>,
    onCommitted?: () => void,
  ): Promise<T & DiskfsPublicCommitMeta> {
    this.assertAdmissible()
    return this.runSerializedCommit(async () => {
      await this.settleBarrier()
      if (!durable) await this.admitGrowth()
      const { result, receipt } = await this.applyPublicOp(
        fn,
        (applied) => durable && !replaysDurableReceipt(applied),
      )
      const meta = publicCommitMeta(this.volumeId, durable, result, receipt)
      onCommitted?.()
      return { ...result, ...meta }
    })
  }

  /**
   * On the chain with no barrier in flight: run `op` and, when `durable` says so, commit it. An
   * operation whose own commit finds no room is undone, so its caller may try it again; what was
   * uncommitted before it stays.
   */
  private async applyPublicOp<T>(
    op: () => Promise<T>,
    durable: (result: T) => boolean,
  ): Promise<{ readonly result: T; readonly receipt: CommitReceipt }> {
    let barrier: CommitBarrier | undefined
    try {
      await this.dropUnreachableBlocks()
      const result = await this.withOpRollback(async () => {
        const applied = await op()
        if (durable(applied)) barrier = await this.freezeCommit()
        return applied
      })
      const receipt = await barrier?.epoch.outcome
      return { result, receipt: receipt ?? this.appliedReceipt() }
    } catch (error) {
      this.rollbackIfFaulted()
      throw error
    }
  }

  /** The commit an operation that is not committed yet was applied over. */
  private appliedReceipt(): CommitReceipt {
    return {
      kind: "durable",
      volume: this.volumeId,
      commit: this.commitSequence,
      throughMutation: this.mutationSeq,
    }
  }

  /** Abort an uncommitted FileStage and release its stage record. */
  async abortFileStage(stage: FileStageHandle): Promise<void> {
    if (stage.closed) return
    this.assertAdmissible()
    await this.runSerializedCommit(() => {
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
    return this.commitFailure !== undefined && !this.isFaulted && this.hasUncommittedWork()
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
    return this.retirement.promise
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

  private async retire(): Promise<void> {
    this.closing = true
    this.gcSchedule?.stop()
    const { failed, unsaved } = await this.finalCommit()
    this.released = true
    await this.commitChain.catch(() => undefined)
    this.activeStages.clear()
    this.pendingBlocks.clear()
    this.revisions.clear()
    this.blockBackedRevisionCount = 0
    this.revisionReads.clear()
    this.dataCache.clear()
    this.inodeCache.clear()
    this.btree.clearCache()
    const unclosed = await this.disk.close().then(
      () => [],
      (error: unknown) => [error],
    )
    this.retirement.resolve(unsaved.concat(unclosed))
    throwFailures(failed.concat(unclosed), "Volume release failed")
  }

  private async finalCommit(): Promise<FinalCommit> {
    this.syncDiskFault()
    if (this.readOnlyDriver || this.relinquished) return COMMITTED
    if (this.publicationFaulted) return { failed: [], unsaved: [publicationFault(this.disk)] }
    // Operations admitted before `closing`, and a collection already running, are queued ahead
    // of this sync's chain turn. A whole-volume sync: the release covers whatever survived, not
    // one mutation, even on a clean volume.
    try {
      await this.sync(0n)
      return COMMITTED
    } catch (error) {
      // Relinquishing meanwhile cancelled this commit, and dropping its work is no failure.
      return { failed: [error], unsaved: this.relinquished ? [] : [error] }
    }
  }

  private syncDiskFault(): void {
    if (this.disk.faulted) this.publicationFaulted = true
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
    for (const ext of this.allocator.listExtents()) {
      this.provisionedExtents.add(ext.extentId)
    }
    this.committed = this.captureSnapshot()
  }

  private gcHost(): DiskfsGcHost {
    return {
      disk: this.disk,
      btree: this.btree,
      allocator: this.allocator,
      activeSlot: () => this.activeSlot,
      workingRoots: this.roots,
      pendingBlocks: this.pendingBlocks,
      pinnedRevisions: { [Symbol.iterator]: () => this.revisions.values() },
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
      onExtentReclaimed: (extentId) => {
        this.provisionedExtents.delete(extentId)
      },
      syncDiskFault: () => this.syncDiskFault(),
    }
  }

  private compactionHost(): DiskfsCompactionHost {
    return {
      ...this.gcHost(),
      roots: this.roots,
      withOpRollback: (fn) => this.withOpRollback(fn),
      setExcludedAllocationExtents: (extents) => {
        this.excludedAllocationExtents = extents
      },
      allocateDataBlock: (bytes) => this.allocateDataBlock(bytes),
    }
  }

  private effectiveBlockLimit(): bigint {
    return diskfsEffectiveBlockLimit({
      maxBlocks: this.maxBlocks,
      inRecovery: this.inRecovery,
      inCommit: this.inCommit,
      freeBlockCount: this.allocator.freeBlockCount,
      recoveryItems: this.persistedStageCount + this.openOrphanCount,
    })
  }

  private allocatorRestoreOptions(): AllocatorRestoreOptions {
    const pinnedFloor = minPinnedAllocation(this.revisions)
    return {
      preserveHighWater: this.publicationFaulted || this.blockBackedRevisionCount > 0,
      minAllocatedBlocks: pinnedFloor.allocatedBlocks,
      minHighWaterMark: pinnedFloor.highWaterMark,
      pinnedPbns: collectPinnedPendingPbns(this.revisions, [
        this.frozenAllocatedPbns,
        this.epochAllocatedPbns,
      ]),
    }
  }

  /** Restore allocator state without returning blocks still referenced by revision leases. */
  private restoreAllocator(snapshot: AllocatorSnapshot): void {
    this.allocator.restoreSnapshot(snapshot, this.allocatorRestoreOptions())
  }

  private rollbackAllocatorSavepoint(): void {
    this.allocator.rollbackSavepoint(this.allocatorRestoreOptions())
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
    if (this.blockBackedRevisionCount === 0) this.epochAllocatedPbns.clear()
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
    this.frozenPbns.clear()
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
    for (const pbn of this.frozenAllocatedPbns) this.epochAllocatedPbns.add(pbn)
    this.frozenAllocatedPbns = new Set()
  }

  /**
   * After a failed barrier: return to the last durable state, as a failed in-chain commit always
   * did. Stages written into the failed prefix can never commit on this faulted volume.
   */
  private rollbackIfFaulted(): void {
    if (!this.faultRollbackPending) return
    this.faultRollbackPending = false
    this.rollbackToCommitted()
    for (const stage of this.activeStages.values()) stage.closed = true
    this.activeStages.clear()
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

  private async withOpRollback<T>(fn: () => Promise<T>): Promise<T> {
    const savedRoots = cloneRoots(this.roots)
    const savedNextIno = this.nextIno
    const savedNextInc = this.nextIncarnation
    const savedMutSeq = this.mutationSeq
    this.allocator.beginSavepoint()
    const savedDirty = this.dirty
    const savedOrphanCount = this.openOrphanCount
    const savedStageCount = this.persistedStageCount
    const prevUndo = this.opUndo
    const undo: OpUndoLog = {
      newPbns: [],
      newPbnSet: new Set(),
      prevBlocks: new Map(),
    }
    this.opUndo = undo
    const outermost = !prevUndo
    if (outermost) this.view.beginOp()
    let published = false
    try {
      const result = await fn()
      this.allocator.commitSavepoint()
      mergeNestedUndo(prevUndo, undo)
      published = outermost
      if (outermost) this.commitFailure?.noteChange()
      return result
    } catch (err) {
      this.syncDiskFault()
      this.roots = savedRoots
      this.nextIno = savedNextIno
      this.nextIncarnation = savedNextInc
      this.mutationSeq = savedMutSeq
      this.rollbackAllocatorSavepoint()
      this.dirty = savedDirty
      this.openOrphanCount = savedOrphanCount
      this.persistedStageCount = savedStageCount
      if (undo.newPbns.length > 0 || undo.prevBlocks.size > 0) {
        revertPendingBlockUndo(
          this.pendingBlocks.mutable(),
          this.btree,
          undo.newPbns,
          undo.prevBlocks,
        )
      }
      // The outermost op's overlay goes with `endOp`; reads never saw it.
      if (!outermost) this.inodeCache.forgetOpWrites()
      throw err
    } finally {
      this.opUndo = prevUndo
      if (outermost) this.view.endOp(published)
    }
  }

  private async runSerializedCommit<T>(fn: () => Promise<T>): Promise<T> {
    const res = this.commitChain.then(fn, fn)
    const settle = () => this.gcSchedule?.collectIfDue()
    this.commitChain = res.then(settle, settle)
    return res
  }

  private ensureExtentProvisioned(
    extentId: number,
    group: ExtentLocalityGroup,
  ): void | Promise<void> {
    if (this.provisionedExtents.has(extentId)) {
      this.allocator.registerExtent(extentId, group)
      return undefined
    }
    return this.provisionNewExtent(extentId, group)
  }

  private async provisionNewExtent(extentId: number, group: ExtentLocalityGroup): Promise<void> {
    await this.disk.provisionExtent(extentId)
    this.provisionedExtents.add(extentId)
    this.allocator.registerExtent(extentId, group)
  }

  private reservePbn(group: ExtentLocalityGroup): bigint | Promise<bigint> {
    return this.allocator.allocatePbn(
      { group, excludeExtents: this.excludedAllocationExtents },
      this.effectiveBlockLimit(),
      this.maxBlocks,
      (extId, extGroup) => this.ensureExtentProvisioned(extId, extGroup),
    )
  }

  /** Only an op rewrites a page in place: one allocated this epoch that no read can reach. */
  private canUpdatePendingNodeInPlace(pbn: bigint): boolean {
    return (
      !this.inCommit &&
      this.opUndo !== undefined &&
      this.blockBackedRevisionCount === 0 &&
      this.view.canRewrite(pbn) &&
      this.pendingBlocks.has(pbn) &&
      !this.frozenPbns.has(pbn)
    )
  }

  private recordPendingBlockUndo(pbn: bigint, prev: Uint8Array | undefined): void {
    const undo = this.opUndo
    if (!undo || undo.newPbnSet.has(pbn)) return
    if (prev === undefined) {
      undo.newPbnSet.add(pbn)
      undo.newPbns.push(pbn)
      return
    }
    if (!undo.prevBlocks.has(pbn)) undo.prevBlocks.set(pbn, prev)
  }

  private setPendingBlock(pbn: bigint, bytes: Uint8Array): void {
    this.dataCache.delete(pbn)
    const pending = this.pendingBlocks.mutable()
    this.recordPendingBlockUndo(pbn, pending.get(pbn))
    pending.set(pbn, bytes)
  }

  private updatePendingNodeInPlace(
    pbn: bigint,
    bytes: Uint8Array,
    incarnation: bigint,
    crc: number,
  ): PhysicalRef {
    this.view.rewriting(pbn)
    this.setPendingBlock(pbn, bytes)
    return { pbn, incarnation, crc }
  }

  private allocateBlock(
    bytes: Uint8Array,
    incarnation: bigint,
    precomputedCrc?: number,
  ): PhysicalRef | Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Allocated block must be 4 KiB")
    }
    const reserved = this.reservePbn(EXTENT_GROUP_METADATA)
    if (reserved instanceof Promise) {
      return reserved.then((pbn) =>
        this.finishAllocateBlock(pbn, bytes, incarnation, precomputedCrc),
      )
    }
    return this.finishAllocateBlock(reserved, bytes, incarnation, precomputedCrc)
  }

  private finishAllocateBlock(
    pbn: bigint,
    bytes: Uint8Array,
    incarnation: bigint,
    precomputedCrc: number | undefined,
  ): PhysicalRef {
    this.epochAllocatedPbns.add(pbn)
    this.view.noteOpPage(pbn)
    const stored = precomputedCrc !== undefined ? bytes : new Uint8Array(bytes)
    this.setPendingBlock(pbn, stored)
    const checksum = precomputedCrc ?? crc32(stored, 0, BLOCK_SIZE - 4)
    return { pbn, incarnation, crc: checksum }
  }

  private async allocateDataBlock(bytes: Uint8Array, owned = false): Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Data block must be 4 KiB")
    }
    const pbn = await this.reservePbn(EXTENT_GROUP_DATA)
    this.epochAllocatedPbns.add(pbn)
    const stored = owned ? bytes : new Uint8Array(bytes)
    this.setPendingBlock(pbn, stored)
    const dataCrc = crc32(stored, 0, BLOCK_SIZE)
    return { pbn, incarnation: this.allocIncarnation(), crc: dataCrc }
  }

  /** Stage spill: writes this epoch's blocks early. Frozen blocks belong to the in-flight barrier. */
  private async flushPendingBlocksToDiskOnly(): Promise<void> {
    const pbns = this.unfrozenPendingPbns()
    if (pbns.length === 0) return
    await this.writeItems(this.sortedPendingItems(pbns))
    this.pendingBlocks.evict(pbns, (pbn, bytes) => this.cacheDataBlock(pbn, bytes))
  }

  private unfrozenPendingPbns(): bigint[] {
    if (this.frozenPbns.size === 0) return Array.from(this.pendingBlocks.keys())
    return Array.from(this.pendingBlocks.keys()).filter((pbn) => !this.frozenPbns.has(pbn))
  }

  private sortedPendingItems(pbns: readonly bigint[]): ExtentWriteBatchItem[] {
    return sortedPendingWriteItems(this.pendingBlocks, compareWriteItems, pbns)
  }

  private sortedAllPendingItems(): ExtentWriteBatchItem[] {
    return sortedPendingWriteItems(this.pendingBlocks, compareWriteItems)
  }

  private writeItems(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    return writeDiskItems(this.disk, items, () => this.syncDiskFault())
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

  /** On the chain, outside any operation and with no barrier in flight. */
  private async startCommit(options?: CommitOptions): Promise<CommitBarrier> {
    try {
      await this.dropUnreachableBlocks()
      return await this.freezeCommit(options)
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
      await this.commitInternal(options)
    } catch (error) {
      if (!this.publicationFaulted) this.rollbackToCommitted()
      throw error
    }
  }

  /**
   * On the chain, outside any operation, before a failed commit is tried again: forget waiting
   * blocks of files deleted or rewritten since. A program that deletes what did not fit then needs
   * no room for it. The blocks' numbers go back to the allocator with the next collection.
   */
  private async dropUnreachableBlocks(): Promise<void> {
    if (this.commitFailure === undefined) return
    // A read in flight may still walk older roots.
    await this.reads.drain()
    const reachable = await reachablePendingBlocks(this.btree, this.roots, this.pendingBlocks)
    const dropped = Array.from(this.pendingBlocks.keys()).filter((pbn) => !reachable.has(pbn))
    this.pendingBlocks.evict(dropped, (pbn) => this.btree.evictCachedPage(pbn))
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
  private async freezeCommit(options?: CommitOptions): Promise<CommitBarrier> {
    this.inCommit = true
    try {
      const root = await this.withOpRollback(() => this.writeEpoch(options))
      this.commitFailure = undefined
      return this.freezeEpoch(root, options)
    } catch (error) {
      this.commitFailure = new FailedCommit(error)
      if (this.publicationFaulted) this.faultRollbackPending = true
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
      excludeExtents: this.excludedAllocationExtents,
      maxBlocks: this.maxBlocks,
      pendingGcFree: options?.pendingGcFree,
      ensureExtentProvisioned: (extId, extGroup) => this.ensureExtentProvisioned(extId, extGroup),
    })
    this.roots.extents = serialized.extents
    this.roots.freeIntervals = serialized.freeIntervals
    this.roots.reservedIntervals = serialized.reservedIntervals
    const rootPbn = serialized.rootPbn
    this.epochAllocatedPbns.add(rootPbn)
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
    })
    this.setPendingBlock(rootPbn, root.rootPage)
    await this.writeItems(this.sortedAllPendingItems())
    return root
  }

  private freezeEpoch(root: DiskfsCommitRoot, options: CommitOptions | undefined): CommitBarrier {
    for (const pbn of this.pendingBlocks.keys()) this.frozenPbns.add(pbn)
    // Blocks a stage spill already wrote this epoch stop being rollback-owned only when it lands.
    this.frozenAllocatedPbns = this.epochAllocatedPbns
    this.epochAllocatedPbns = new Set()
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
      this.publicationFaulted = true
      this.faultRollbackPending = true
      this.barrier = undefined
      barrier.epoch.reject(err)
      return
    }
    this.pendingBlocks.evict(this.frozenPbns, (pbn, bytes) => this.cacheDataBlock(pbn, bytes))
    this.frozenPbns.clear()
    this.frozenAllocatedPbns = new Set()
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
    this.gcSchedule?.noteDroppedBlocks(this.inodeCache.peek(node.ino), node.blocks)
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
      openRefs: this.openRefs,
      allocIncarnation: () => this.allocIncarnation(),
      nextMetadataVersion: (prev) => this.nextMetadataVersion(prev),
      putInode: (node) => this.putInode(node),
      requireInode: (ino) => this.requireInode(ino),
      hasActiveRevision: (ino) => this.hasActiveRevision(ino),
      stageHost: () => this.stageHost(),
      recordOpenOrphan: (ino) => {
        this.openOrphanCount++
        this.scheduleOrphanReclaim(ino)
      },
      noteUnlinked: (child, parent) => {
        if (child.kind === NodeKinds.DIRECTORY && this.openRefs.has(child.ino)) {
          this.removedDirParents.set(child.ino, parent)
        }
      },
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
    this.gcSchedule?.noteDroppedBlocks(this.inodeCache.peek(ino), 0n)
    await deleteDiskInodeAndBlocks(this.btree, this.roots, ino)
    this.inodeCache.delete(ino)
  }
}
