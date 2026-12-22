import { Errno, VfsErrnoError } from "../errno.js"
import { type CowBTree, computeBulkLoadPageCount, type BTreeEntry } from "./btree.js"
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  EXTENT_STATE_ACTIVE,
  EXTENT_STATE_RECLAIMING,
  decodeExtentState,
  decodeFreeIntervalCount,
  encodeExtentState,
  encodeFreeIntervalCount,
  type ExtentLocalityGroup,
  type ExtentStateRecord,
  type FreeIntervalRecord,
} from "./codec.js"
import type { ExtentDisk } from "./disk.js"
import {
  BLOCKS_PER_EXTENT,
  CorruptDiskError,
  NULL_PHYSICAL_REF,
  packPbn,
  unpackPbn,
  type BlockAddress,
  type PhysicalRef,
} from "./format.js"
import { KeyTag, decodeU64Key, encodeU64Key } from "./keys.js"
import { VfsErrorCode } from "../shared/error-code.js"

const BLOCKS_PER_EXTENT_BIG = BigInt(BLOCKS_PER_EXTENT)

export interface AllocatorSnapshot {
  readonly freeIntervals: readonly FreeIntervalRecord[]
  readonly reservedBlocks: readonly bigint[]
  readonly extents: ReadonlyMap<number, ExtentStateRecord>
  readonly extentCursors: ReadonlyMap<number, number>
  readonly allocatedBlocks: bigint
  readonly highWaterMark: bigint
  readonly nextExtentId: number
  readonly activeMetaExtent: number
  readonly activeDataExtent: number
}

export interface GcUniverseSnapshot {
  readonly highWaterMark: bigint
  readonly freeIntervals: readonly FreeIntervalRecord[]
  readonly reservedBlocks: readonly bigint[]
  readonly reclaimingExtents: ReadonlySet<number>
}

export interface AllocateBlockOptions {
  readonly group: ExtentLocalityGroup
  readonly excludeExtents?: ReadonlySet<number>
  /** The site is full: take any free block, first those the disk holds, rather than make an extent longer. */
  readonly reuseFirst?: boolean
}

export interface AllocatorRestoreOptions {
  readonly preserveHighWater: boolean
  readonly minAllocatedBlocks: bigint
  readonly minHighWaterMark: bigint
  readonly pinnedPbns?: Iterable<bigint>
}

interface SavedExtentEntry {
  readonly record: ExtentStateRecord | undefined
  readonly cursor: number | undefined
}

interface AllocatorSavepoint {
  readonly allocatedBlocks: bigint
  readonly highWaterMark: bigint
  readonly nextExtentId: number
  readonly activeMetaExtent: number
  readonly activeDataExtent: number
  readonly savedReservedBlocks: readonly bigint[]
  poppedFreePbns: bigint[] | undefined
  prevExtents: Map<number, SavedExtentEntry> | undefined
}

export interface CommitSerializationOptions {
  readonly btree: CowBTree
  readonly existingExtentsRoot: PhysicalRef
  readonly existingFreeRoot: PhysicalRef
  readonly excludeExtents: ReadonlySet<number> | undefined
  readonly reuseFirst: boolean
  readonly maxBlocks: bigint
  readonly pendingGcFree: readonly FreeIntervalRecord[] | undefined
}

export interface CommitSerializationResult {
  readonly extents: PhysicalRef
  readonly freeIntervals: PhysicalRef
  readonly reservedIntervals: PhysicalRef
  readonly rootPbn: bigint
}

/**
 * Coalesced per-extent free-interval allocator with:
 * - Exact pre-computed bulk-loaded commit serialization from an isolated reserve pool `R`
 *   breaking free-tree self-recursion with zero scratch leakage and zero post-plan bumping (§7.4)
 * - Strict physical `maxBlocks` cap on total extent lengths (`sum(extentCursors) <= maxBlocks`)
 * - Separate metadata vs data locality-group extent placement (falling back seamlessly on small caps)
 * - Exclusive `RECLAIMING` extent gating so reclaiming/truncating extents never admit allocations
 */
export class DiskfsAllocator {
  private freeIntervals: FreeIntervalRecord[] = []
  private totalFreeBlocks = 0n
  private reservedBlocks: bigint[] = []
  private readonly extents = new Map<number, ExtentStateRecord>()
  private readonly extentCursors = new Map<number, number>()
  /** Where the disk's part of each extent ends. Blocks past it were allocated but never written. */
  private readonly writtenEnds = new Map<number, number>()
  private needsMeasurement = false
  private readonly savepoints: AllocatorSavepoint[] = []
  private allocatedBlocks = 0n
  private highWaterMark = 0n
  private nextExtentId = 0
  private activeMetaExtent = 0
  private activeDataExtent = -1
  private serializingMetadata = false
  private commitScratchBlocks: bigint[] = []
  private dirtyTrees = false

  get currentAllocatedBlocks(): bigint {
    return this.allocatedBlocks
  }

  get currentHighWaterMark(): bigint {
    return this.highWaterMark
  }

  get freeBlockCount(): bigint {
    return this.totalFreeBlocks
  }

  get reservedMetadataCount(): number {
    return this.reservedBlocks.length
  }

  /** Net non-free, non-reserved blocks (live + pending + commit scratch). */
  get liveAllocatedBlocks(): bigint {
    const free = this.freeBlockCount
    const reserved = BigInt(this.reservedBlocks.length)
    const available = free + reserved
    return this.allocatedBlocks > available ? this.allocatedBlocks - available : 0n
  }

  get isDirty(): boolean {
    return this.dirtyTrees
  }

  getExtent(extentId: number): ExtentStateRecord | undefined {
    const rec = this.extents.get(extentId)
    if (!rec) return undefined
    const cursor = this.extentCursors.get(extentId) ?? rec.allocatedBlocks
    return { ...rec, allocatedBlocks: cursor }
  }

  listExtents(): ExtentStateRecord[] {
    const out: ExtentStateRecord[] = []
    for (const rec of this.extents.values()) {
      const cursor = this.extentCursors.get(rec.extentId) ?? rec.allocatedBlocks
      out.push({ ...rec, allocatedBlocks: cursor })
    }
    out.sort((a, b) => a.extentId - b.extentId)
    return out
  }

  getReclaimingExtents(): Set<number> {
    const out = new Set<number>()
    for (const ext of this.extents.values()) {
      if (ext.state === EXTENT_STATE_RECLAIMING) out.add(ext.extentId)
    }
    return out
  }

  listFreeIntervals(): readonly FreeIntervalRecord[] {
    return this.freeIntervals.slice()
  }

  listReservedBlocks(): readonly bigint[] {
    return this.reservedBlocks.slice()
  }

  /** Initialize allocator state strictly from the saved `EXTENT`, `FREE`, and `RESERVED` trees. */
  async loadFromTrees(
    btree: CowBTree,
    extentsRoot: PhysicalRef,
    freeRoot: PhysicalRef,
    reservedRoot: PhysicalRef,
    allocatedBlocks: bigint,
    highWaterMark: bigint,
  ): Promise<void> {
    this.freeIntervals = []
    this.totalFreeBlocks = 0n
    this.reservedBlocks = []
    this.extents.clear()
    this.extentCursors.clear()
    this.writtenEnds.clear()
    this.savepoints.length = 0
    this.allocatedBlocks = 0n
    this.highWaterMark = highWaterMark
    this.nextExtentId = 0
    this.activeMetaExtent = 0
    this.activeDataExtent = -1
    this.serializingMetadata = false
    this.commitScratchBlocks = []
    this.dirtyTrees = false

    for (const entry of await btree.scanAll(extentsRoot)) {
      decodeU64Key(entry.key, KeyTag.EXTENT)
      const rec = decodeExtentState(entry.value)
      this.extents.set(rec.extentId, rec)
      this.extentCursors.set(rec.extentId, rec.allocatedBlocks)
      this.allocatedBlocks += BigInt(rec.allocatedBlocks)
      if (rec.extentId >= this.nextExtentId) this.nextExtentId = rec.extentId + 1
      if (rec.state === EXTENT_STATE_ACTIVE) {
        if (rec.localityGroup === EXTENT_GROUP_DATA) this.activeDataExtent = rec.extentId
        else this.activeMetaExtent = rec.extentId
      }
    }

    if (this.extents.size === 0) {
      this.allocatedBlocks = allocatedBlocks
    } else {
      this.recomputeHighWaterMark()
    }

    for (const run of await loadRuns(btree, freeRoot, KeyTag.FREE_INTERVAL)) {
      this.addFree(run.startPbn, run.blockCount)
    }
    for (const run of await loadRuns(btree, reservedRoot, KeyTag.RESERVED_INTERVAL)) {
      for (let i = 0n; i < run.blockCount; i++) this.reservedBlocks.push(run.startPbn + i)
    }
    this.findWrittenEnds()
    this.needsMeasurement = true
    this.dirtyTrees = false
  }

  /** The saved trees do not tell whether the spare blocks at the end of an extent were ever written. */
  private findWrittenEnds(): void {
    const spare = new Set(this.reservedBlocks)
    for (const [extent, cursor] of this.extentCursors) {
      let end = cursor
      while (end > 0 && spare.has(packPbn({ extent, block: end - 1 }))) end--
      this.writtenEnds.set(extent, end)
    }
  }

  /** Recheck the estimate made on open. A revision may have held unwritten blocks at the end. */
  async measureFiles(disk: ExtentDisk): Promise<void> {
    if (!this.needsMeasurement || !disk.extentLengths) return
    const ids: number[] = []
    for (const [id, end] of this.writtenEnds) {
      if (end > 0 && this.extents.get(id)?.state === EXTENT_STATE_ACTIVE) ids.push(id)
    }
    const lengths = await disk.extentLengths(ids)
    for (const [index, id] of ids.entries()) this.writtenEnds.set(id, lengths[index]!)
    this.needsMeasurement = false
  }

  /** The disk holds its extents at least up to these blocks. */
  noteWritten(addresses: Iterable<BlockAddress>): void {
    for (const { extent, block } of addresses) {
      if (block >= (this.writtenEnds.get(extent) ?? 0)) this.writtenEnds.set(extent, block + 1)
    }
  }

  /** Whether the disk holds this block. An extent's file may end before blocks it has allocated. */
  isWritten(pbn: bigint): boolean {
    const { extent, block } = unpackPbn(pbn)
    return block < (this.writtenEnds.get(extent) ?? 0)
  }

  /**
   * Only the part of each file the allocator can reach. A crash before truncation or a rollback
   * after a spill can leave a longer file, even one whose entire extent has gone away.
   */
  get blocksOnDisk(): number {
    let blocks = 0
    for (const [id, cursor] of this.extentCursors) {
      blocks += Math.min(cursor, this.writtenEnds.get(id) ?? 0)
    }
    return blocks
  }

  /** The free and spare blocks that can be written without making a file longer. */
  get freeBlocksOnDisk(): number {
    let blocks = 0
    for (const { startPbn, blockCount } of this.freeIntervals) {
      const { extent, block } = unpackPbn(startPbn)
      const onDisk = (this.writtenEnds.get(extent) ?? 0) - block
      blocks += Math.max(0, Math.min(Number(blockCount), onDisk))
    }
    for (const pbn of this.reservedBlocks) if (this.isWritten(pbn)) blocks++
    return blocks
  }

  captureSnapshot(): AllocatorSnapshot {
    return {
      freeIntervals: this.freeIntervals.map((iv) => ({ ...iv })),
      reservedBlocks: this.reservedBlocks.slice(),
      extents: new Map(Array.from(this.extents.entries(), ([k, v]) => [k, { ...v }])),
      extentCursors: new Map(this.extentCursors),
      allocatedBlocks: this.allocatedBlocks,
      highWaterMark: this.highWaterMark,
      nextExtentId: this.nextExtentId,
      activeMetaExtent: this.activeMetaExtent,
      activeDataExtent: this.activeDataExtent,
    }
  }

  beginSavepoint(): void {
    this.savepoints.push({
      allocatedBlocks: this.allocatedBlocks,
      highWaterMark: this.highWaterMark,
      nextExtentId: this.nextExtentId,
      activeMetaExtent: this.activeMetaExtent,
      activeDataExtent: this.activeDataExtent,
      savedReservedBlocks: this.reservedBlocks.slice(),
      poppedFreePbns: undefined,
      prevExtents: undefined,
    })
  }

  commitSavepoint(): void {
    const top = this.savepoints.pop()
    if (!top) return
    const parent = this.savepoints[this.savepoints.length - 1]
    if (!parent) return
    mergeSavepointIntoParent(parent, top)
  }

  /** Return to exactly the state the latest savepoint began from. */
  rollbackSavepoint(): void {
    const sp = this.savepoints.pop()
    if (!sp) return
    for (const pbn of sp.poppedFreePbns ?? []) {
      this.addFree(pbn, 1n)
    }
    this.reservedBlocks = sp.savedReservedBlocks.slice()
    this.activeMetaExtent = sp.activeMetaExtent
    this.activeDataExtent = sp.activeDataExtent
    this.restoreSavedExtents(sp.prevExtents)
    this.nextExtentId = sp.nextExtentId
    this.allocatedBlocks = sp.allocatedBlocks
    this.highWaterMark = sp.highWaterMark
    this.serializingMetadata = false
    this.commitScratchBlocks = []
    this.dirtyTrees = true
  }

  private restoreSavedExtents(
    prevExtents: ReadonlyMap<number, SavedExtentEntry> | undefined,
  ): void {
    if (!prevExtents) return
    for (const [extId, saved] of prevExtents) {
      if (saved.record === undefined) this.extents.delete(extId)
      else this.extents.set(extId, saved.record)
      if (saved.cursor === undefined) this.extentCursors.delete(extId)
      else this.extentCursors.set(extId, saved.cursor)
    }
  }

  private recordExtentBeforeMutation(extentId: number): void {
    const top = this.savepoints[this.savepoints.length - 1]
    if (!top) return
    let prevExtents = top.prevExtents
    if (!prevExtents) {
      prevExtents = new Map()
      top.prevExtents = prevExtents
    }
    if (prevExtents.has(extentId)) return
    const rec = this.extents.get(extentId)
    prevExtents.set(extentId, {
      record: rec ? { ...rec } : undefined,
      cursor: this.extentCursors.get(extentId),
    })
  }

  private recordPoppedFreePbn(pbn: bigint): void {
    const top = this.savepoints[this.savepoints.length - 1]
    if (!top) return
    if (!top.poppedFreePbns) top.poppedFreePbns = [pbn]
    else top.poppedFreePbns.push(pbn)
  }

  restoreSnapshot(snap: AllocatorSnapshot, options: AllocatorRestoreOptions): void {
    const prevCursors = new Map(this.extentCursors)
    const prevExtents = new Map(this.extents)
    const prevNextExtent = this.nextExtentId
    this.savepoints.length = 0
    this.freeIntervals = snap.freeIntervals.map((iv) => ({ ...iv }))
    let freeTotal = 0n
    for (const iv of this.freeIntervals) freeTotal += iv.blockCount
    this.totalFreeBlocks = freeTotal
    this.reservedBlocks = snap.reservedBlocks.slice()
    this.extents.clear()
    for (const [k, v] of snap.extents) this.extents.set(k, { ...v })
    this.extentCursors.clear()
    for (const [k, v] of snap.extentCursors) this.extentCursors.set(k, v)

    const preserveCursors =
      options.preserveHighWater || options.minHighWaterMark > snap.highWaterMark
    if (!options.preserveHighWater) {
      this.activeMetaExtent = snap.activeMetaExtent
      this.activeDataExtent = snap.activeDataExtent
    }
    this.nextExtentId = preserveCursors
      ? Math.max(snap.nextExtentId, prevNextExtent)
      : snap.nextExtentId
    if (preserveCursors) {
      this.mergeExtentCursors(prevCursors, prevExtents)
    }
    this.recomputePhysicalTotals(
      options.preserveHighWater ? 0n : options.minAllocatedBlocks,
      options.preserveHighWater ? 0n : options.minHighWaterMark,
    )
    if (options.pinnedPbns) {
      this.excludePinnedPbns(options.pinnedPbns)
    }
    this.serializingMetadata = false
    this.commitScratchBlocks = []
    // The snapshot may predate tree changes the working epoch still needs (an op rollback
    // inside a dirty epoch), and restoring may move cursors or exclude pinned blocks: the next
    // commit always reserializes the allocator trees.
    this.dirtyTrees = true
  }

  private mergeExtentCursors(
    prevCursors: ReadonlyMap<number, number>,
    prevExtents: ReadonlyMap<number, ExtentStateRecord>,
  ): void {
    for (const [extId, prevCur] of prevCursors) {
      const cur = this.extentCursors.get(extId) ?? 0
      if (prevCur > cur) {
        this.extentCursors.set(extId, prevCur)
        const existing = this.extents.get(extId) ?? prevExtents.get(extId)
        if (existing) {
          this.extents.set(extId, { ...existing, allocatedBlocks: prevCur })
        }
      }
    }
  }

  private excludePinnedPbns(pinnedPbns: Iterable<bigint>): readonly bigint[] {
    const pinnedSet = new Set<bigint>(pinnedPbns)
    if (pinnedSet.size === 0) return []
    const removedFreePbns: bigint[] = []
    for (const pbn of pinnedSet) {
      const before = this.totalFreeBlocks
      this.subtractFreeRange(pbn, pbn + 1n)
      if (this.totalFreeBlocks < before) removedFreePbns.push(pbn)
    }
    this.reservedBlocks = this.reservedBlocks.filter((pbn) => !pinnedSet.has(pbn))
    return removedFreePbns
  }

  snapshotForGc(): GcUniverseSnapshot {
    return {
      highWaterMark: this.highWaterMark,
      freeIntervals: this.freeIntervals.map((iv) => ({ ...iv })),
      reservedBlocks: this.reservedBlocks.slice(),
      reclaimingExtents: this.getReclaimingExtents(),
    }
  }

  /**
   * Allocate one physical 4 KiB block obeying:
   * 1. In `serializingMetadata` mode: pops strictly from pre-sized `commitScratchBlocks` (zero
   *    bumping, zero free-tree access, zero re-dirtying).
   * 2. Otherwise: enforces `liveAllocatedBlocks < limitBlocks` (preserving crash-recovery headroom)
   *    AND strict physical cap `allocatedBlocks < maxBlocks` (never growing extents past `maxBlocks`).
   */
  allocatePbn(opts: AllocateBlockOptions, limitBlocks: bigint, maxBlocks: bigint): bigint {
    if (this.serializingMetadata) {
      const scratch = this.popCommitScratch(opts.excludeExtents)
      if (scratch !== undefined) return scratch
      throw new VfsErrnoError(Errno.ENOSPC, "Allocator commit scratch pool exhausted")
    }

    if (this.liveAllocatedBlocks >= limitBlocks) {
      throw new VfsErrnoError(Errno.ENOSPC, "Diskfs storage growth limit reached")
    }

    if (opts.reuseFirst) {
      const free =
        this.popFreeBlock(opts.group, opts.excludeExtents, false, true) ??
        this.popFreeBlock(opts.group, opts.excludeExtents, false)
      if (free !== undefined) {
        this.dirtyTrees = true
        return free
      }
    }

    // 1. Prefer a free interval in an active extent matching the requested locality group.
    const sameGroup = this.popFreeBlock(opts.group, opts.excludeExtents, true)
    if (sameGroup !== undefined) {
      this.dirtyTrees = true
      return sameGroup
    }

    // 2. When volume cap permits separate locality extents (>= 2 extents) AND physical extent
    //    length has room below `maxBlocks`, prefer keeping metadata and data in separate extents.
    const separateGroups = maxBlocks >= BLOCKS_PER_EXTENT_BIG * 2n
    if (separateGroups && this.allocatedBlocks < maxBlocks) {
      const targetExt = this.pickActiveExtentForGroup(opts.group, opts.excludeExtents, true)
      if (targetExt >= 0) {
        return this.bumpInExtent(targetExt, opts.group)
      }
    }

    // 3. Reuse any non-reclaiming, non-excluded free interval across any group (zero physical growth!).
    const anyFree = this.popFreeBlock(opts.group, opts.excludeExtents, false)
    if (anyFree !== undefined) {
      this.dirtyTrees = true
      return anyFree
    }

    // 4. Fall back to monotonic bump strictly within `maxBlocks`!
    return this.allocateByBump(opts.group, opts.excludeExtents, maxBlocks, separateGroups)
  }

  /**
   * Prepare and bulk-serialize allocator trees (`extents`, `freeIntervals`, `reservedIntervals`)
   * plus allocate the exact `rootPbn` from an isolated `commitScratchBlocks` slice of `R`:
   * - Computes exact bulk-load page counts deterministically BEFORE entering serialization.
   * - Tops up `R` (respecting `excludeExtents`, never touching `pendingGcFree`!) BEFORE finalizing
   *   `extEntries`, so zero bumps occur during serialization and saved extent cursors match 100%.
   * - Consumes 100% of `commitScratchBlocks` (zero leaked scratch blocks!).
   */
  async prepareAndSerializeCommit(
    opts: CommitSerializationOptions,
  ): Promise<CommitSerializationResult> {
    if (opts.reuseFirst) this.dropUnwrittenSpares()
    const hasGcFree = Boolean(opts.pendingGcFree && opts.pendingGcFree.length > 0)
    let rewriteAll =
      this.dirtyTrees || opts.existingExtentsRoot.pbn === NULL_PHYSICAL_REF.pbn || hasGcFree

    // 1. Ensure `reservedBlocks` holds enough usable blocks for this commit. Only replenish when
    //    we actually need more blocks (or on a GC commit to maintain a live reserve R > 0); when
    //    replenishing, top up by a batch margin (+12) so subsequent metadata-only commits reuse R
    //    directly (2 blocks/commit: RootRecord + reservedIntervals) without re-dirtying extents/free!
    let plan = this.computeCommitPlan(rewriteAll, opts.excludeExtents, opts.pendingGcFree)
    //    On a full site a collection keeps no extra ones, which would make the files longer.
    const minReserveAfter = hasGcFree && !opts.reuseFirst ? 4 : 0
    const batchMargin = this.freeBlockCount > 0n ? 12 : minReserveAfter
    for (let pass = 0; pass < 4; pass++) {
      if (plan.exact && plan.usableReserved >= plan.totalNeed + minReserveAfter) break
      const neededBase = Math.max(plan.totalNeed, plan.exact ? 0 : plan.usableReserved + 1)
      const target = neededBase + Math.max(plan.exact ? 0 : 1, batchMargin)
      const added = this.replenishMetadataReserve(target, opts.maxBlocks, {
        group: EXTENT_GROUP_METADATA,
        ...opts,
      })
      if (added > 0) rewriteAll = true
      plan = this.computeCommitPlan(rewriteAll, opts.excludeExtents, opts.pendingGcFree)
      if (plan.exact && plan.usableReserved >= plan.totalNeed + minReserveAfter) break
      if (added === 0) break
    }

    if (!plan.exact || plan.usableReserved < plan.totalNeed) {
      throw new VfsErrnoError(
        Errno.ENOSPC,
        "Insufficient reserved space for exact allocator commit",
      )
    }

    // 2. Pop EXACTLY `plan.totalNeed` blocks from `reservedBlocks` into `commitScratchBlocks`.
    this.beginExactSerialization(plan.totalNeed, opts.excludeExtents)
    try {
      const extents = rewriteAll
        ? await opts.btree.bulkLoadSorted(plan.extEntries)
        : opts.existingExtentsRoot
      const freeIntervals = rewriteAll
        ? await opts.btree.bulkLoadSorted(plan.freeEntries)
        : opts.existingFreeRoot
      const reservedIntervals = await opts.btree.bulkLoadSorted(plan.resEntries)
      const rootPbn = this.popCommitScratch(opts.excludeExtents)
      if (rootPbn === undefined) {
        throw new VfsErrnoError(Errno.ENOSPC, "Missing commit scratch block for RootRecord")
      }
      if (this.commitScratchBlocks.length !== 0) {
        throw new VfsErrnoError(
          Errno.EIO,
          `Allocator commit scratch mismatch: ${this.commitScratchBlocks.length} unconsumed blocks`,
        )
      }
      this.dirtyTrees = false
      return { extents, freeIntervals, reservedIntervals, rootPbn }
    } finally {
      this.endMetadataSerialization()
    }
  }

  /**
   * Merge `pendingGcFree` into live `freeIntervals` ONLY AFTER the durable GC commit barrier
   * has succeeded (Spec §7.4 steps 3 & 6). Does NOT set `dirtyTrees` because those exact intervals
   * are already persisted in the just-committed `freeIntervals` tree.
   */
  applyCommittedGcFree(intervals: readonly FreeIntervalRecord[]): void {
    for (const iv of intervals) {
      this.addFree(iv.startPbn, iv.blockCount)
    }
  }

  /**
   * Which of the blocks in `waiting`, that no commit has landed yet, need less of the site if they
   * are allocated again with `reuseFirst`: ones past the end of what the disk holds, for which
   * there is a free block that it does hold, or at least one nearer the start.
   */
  blocksToMove(waiting: Iterable<bigint>): ReadonlySet<bigint> {
    const moves = new Set<bigint>()
    if (this.totalFreeBlocks === 0n) return moves
    const beyond = Array.from(waiting).filter((pbn) => !this.isWritten(pbn))
    beyond.sort((a, b) => (a < b ? 1 : -1))
    const places = this.placesToReuse()
    for (const pbn of beyond) {
      const place = places.next().value
      if (place === undefined || (place > pbn && !this.isWritten(place))) break
      moves.add(pbn)
    }
    return moves
  }

  /** The free blocks in the order that `reuseFirst` takes them. */
  private *placesToReuse(): Generator<bigint, undefined> {
    for (const written of [true, false]) {
      for (const pbn of this.freeBlocks()) {
        if (this.isWritten(pbn) === written) yield pbn
      }
    }
    return undefined
  }

  private *freeBlocks(): Generator<bigint> {
    for (const { startPbn, blockCount } of this.freeIntervals) {
      for (let pbn = startPbn; pbn < startPbn + blockCount; pbn++) yield pbn
    }
  }

  /** On a full site: end the extents before the spare blocks that would make their files longer. */
  private dropUnwrittenSpares(): void {
    const spare = new Set(this.reservedBlocks)
    for (const [extent, cursor] of Array.from(this.extentCursors)) {
      let end = cursor
      while (end > (this.writtenEnds.get(extent) ?? 0)) {
        if (!spare.delete(packPbn({ extent, block: end - 1 }))) break
        end--
      }
      const record = this.extents.get(extent)
      if (end === cursor || !record) continue
      this.recordExtentBeforeMutation(extent)
      this.extentCursors.set(extent, end)
      this.extents.set(extent, { ...record, allocatedBlocks: end })
      this.allocatedBlocks -= BigInt(cursor - end)
      this.dirtyTrees = true
    }
    this.reservedBlocks = this.reservedBlocks.filter((pbn) => spare.has(pbn))
    this.recomputeHighWaterMark()
  }

  /**
   * Blocks allocated since the last commit that no root names anymore may be allocated again. The
   * extents end at their last block in use once more, unless the disk holds more of them: what is
   * free is then room the volume has.
   */
  freeUncommitted(pbns: readonly bigint[]): void {
    if (pbns.length === 0) return
    for (const iv of coalescePbnsToIntervals(pbns)) {
      this.addFree(iv.startPbn, iv.blockCount)
    }
    for (const { startPbn, blockCount } of this.freeIntervals.slice()) {
      const { extent, block } = unpackPbn(startPbn)
      if (block + Number(blockCount) !== this.extentCursors.get(extent)) continue
      this.shrinkExtentTail(extent, Math.max(block, this.writtenEnds.get(extent) ?? 0))
    }
    this.dirtyTrees = true
  }

  /** Add an extent to the table. Its file is made when its first blocks are written. */
  registerExtent(extentId: number, localityGroup: ExtentLocalityGroup): void {
    if (this.extents.has(extentId)) return
    this.recordExtentBeforeMutation(extentId)
    this.extents.set(extentId, {
      extentId,
      allocatedBlocks: this.extentCursors.get(extentId) ?? 0,
      liveBlocks: 0,
      state: EXTENT_STATE_ACTIVE,
      localityGroup,
    })
    if (extentId >= this.nextExtentId) this.nextExtentId = extentId + 1
    if (localityGroup === EXTENT_GROUP_DATA && this.activeDataExtent < 0) {
      this.activeDataExtent = extentId
    }
    this.dirtyTrees = true
  }

  /** Update per-extent live block counts discovered by tracing GC. */
  updateExtentLiveCounts(liveByExtent: ReadonlyMap<number, number>): void {
    for (const [extId, rec] of this.extents) {
      const live = liveByExtent.get(extId) ?? 0
      const alloc = this.extentCursors.get(extId) ?? rec.allocatedBlocks
      if (rec.liveBlocks !== live || rec.allocatedBlocks !== alloc) {
        this.extents.set(extId, { ...rec, allocatedBlocks: alloc, liveBlocks: live })
        this.dirtyTrees = true
      }
    }
  }

  /** Shrink an extent's allocated tail cursor and strip any free intervals inside the truncated tail. */
  shrinkExtentTail(extentId: number, newBlockCount: number): number {
    const rec = this.extents.get(extentId)
    if (!rec || rec.state !== EXTENT_STATE_ACTIVE) return 0
    const oldCount = this.extentCursors.get(extentId) ?? rec.allocatedBlocks
    if (newBlockCount >= oldCount || newBlockCount < 0) return 0
    const removed = oldCount - newBlockCount
    const tailStart = packPbn({ extent: extentId, block: newBlockCount })
    const tailEnd = packPbn({ extent: extentId, block: oldCount - 1 }) + 1n
    this.subtractFreeRange(tailStart, tailEnd)
    this.extentCursors.set(extentId, newBlockCount)
    this.writtenEnds.set(extentId, Math.min(newBlockCount, this.writtenEnds.get(extentId) ?? 0))
    this.extents.set(extentId, { ...rec, allocatedBlocks: newBlockCount })
    const removedBig = BigInt(removed)
    this.allocatedBlocks =
      this.allocatedBlocks > removedBig ? this.allocatedBlocks - removedBig : 0n
    this.recomputeHighWaterMark()
    this.dirtyTrees = true
    return removed
  }

  /** Transition an empty active extent into `RECLAIMING`, stripping its free/reserved entries. */
  markExtentReclaiming(extentId: number): boolean {
    const rec = this.extents.get(extentId)
    if (!rec || extentId === 0) return false
    if (rec.state === EXTENT_STATE_RECLAIMING) return true
    const extStart = packPbn({ extent: extentId, block: 0 })
    const extEnd = extStart + BLOCKS_PER_EXTENT_BIG
    this.subtractFreeRange(extStart, extEnd)
    this.reservedBlocks = this.reservedBlocks.filter((pbn) => unpackPbn(pbn).extent !== extentId)
    const cursor = this.extentCursors.get(extentId) ?? rec.allocatedBlocks
    this.extents.set(extentId, {
      ...rec,
      allocatedBlocks: cursor,
      liveBlocks: 0,
      state: EXTENT_STATE_RECLAIMING,
    })
    if (this.activeMetaExtent === extentId) this.activeMetaExtent = 0
    if (this.activeDataExtent === extentId) this.activeDataExtent = -1
    this.dirtyTrees = true
    return true
  }

  /** Remove a `RECLAIMING` extent record after `disk.reclaimExtent(extentId)` has settled. */
  finishExtentReclaimed(extentId: number): void {
    const rec = this.extents.get(extentId)
    if (!rec) return
    const cursor = BigInt(this.extentCursors.get(extentId) ?? rec.allocatedBlocks)
    this.extents.delete(extentId)
    this.extentCursors.delete(extentId)
    this.writtenEnds.delete(extentId)
    this.allocatedBlocks = this.allocatedBlocks > cursor ? this.allocatedBlocks - cursor : 0n
    this.recomputeHighWaterMark()
    this.dirtyTrees = true
  }

  private computeCommitPlan(
    rewriteAll: boolean,
    excludeExtents: ReadonlySet<number> | undefined,
    pendingGcFree: readonly FreeIntervalRecord[] | undefined,
  ): {
    readonly exact: boolean
    readonly extEntries: BTreeEntry[]
    readonly freeEntries: BTreeEntry[]
    readonly resEntries: BTreeEntry[]
    readonly totalNeed: number
    readonly usableReserved: number
  } {
    const extEntries = rewriteAll ? this.buildExtentEntries() : []
    const freeEntries = rewriteAll ? this.buildFreeEntries(pendingGcFree) : []
    const extPages = computeBulkLoadPageCount(extEntries)
    const freePages = computeBulkLoadPageCount(freeEntries)
    const usableReserved = this.countUsableReserved(excludeExtents)

    let resPages = 0
    let resEntries: BTreeEntry[] = []
    let exact = false
    for (let iter = 0; iter < 6; iter++) {
      const need = extPages + freePages + resPages + 1
      const remaining = this.simulateRemainingReserved(need, excludeExtents)
      resEntries = buildReservedEntries(remaining)
      const nextResPages = computeBulkLoadPageCount(resEntries)
      if (nextResPages === resPages) {
        exact = true
        break
      }
      resPages = nextResPages
    }
    return {
      exact,
      extEntries,
      freeEntries,
      resEntries,
      totalNeed: extPages + freePages + resPages + 1,
      usableReserved,
    }
  }

  private buildExtentEntries(): BTreeEntry[] {
    return this.listExtents().map((rec) => ({
      key: encodeU64Key(KeyTag.EXTENT, BigInt(rec.extentId)),
      value: encodeExtentState(rec),
    }))
  }

  private buildFreeEntries(pendingGcFree: readonly FreeIntervalRecord[] | undefined): BTreeEntry[] {
    const merged = this.freeIntervals.map((iv) => ({ ...iv }))
    if (pendingGcFree) {
      for (const iv of pendingGcFree) {
        insertFreeInterval(merged, iv.startPbn, iv.blockCount)
      }
    }
    return merged.map((iv) => ({
      key: encodeU64Key(KeyTag.FREE_INTERVAL, iv.startPbn),
      value: encodeFreeIntervalCount(iv.blockCount),
    }))
  }

  private countUsableReserved(excludeExtents: ReadonlySet<number> | undefined): number {
    let count = 0
    for (const pbn of this.reservedBlocks) {
      if (this.isUsableReserved(pbn, excludeExtents)) count++
    }
    return count
  }

  private isUsableReserved(pbn: bigint, excludeExtents: ReadonlySet<number> | undefined): boolean {
    const ext = unpackPbn(pbn).extent
    if (excludeExtents?.has(ext)) return false
    return this.extents.get(ext)?.state !== EXTENT_STATE_RECLAIMING
  }

  private simulateRemainingReserved(
    popCount: number,
    excludeExtents: ReadonlySet<number> | undefined,
  ): bigint[] {
    const remaining: bigint[] = []
    let taken = 0
    for (const pbn of this.reservedBlocks) {
      if (taken < popCount && this.isUsableReserved(pbn, excludeExtents)) {
        taken++
        continue
      }
      remaining.push(pbn)
    }
    return remaining
  }

  private beginExactSerialization(
    scratchCount: number,
    excludeExtents: ReadonlySet<number> | undefined,
  ): void {
    this.serializingMetadata = true
    this.commitScratchBlocks = []
    const remaining: bigint[] = []
    for (const pbn of this.reservedBlocks) {
      if (
        this.commitScratchBlocks.length < scratchCount &&
        this.isUsableReserved(pbn, excludeExtents)
      ) {
        this.commitScratchBlocks.push(pbn)
      } else {
        remaining.push(pbn)
      }
    }
    this.reservedBlocks = remaining
  }

  private endMetadataSerialization(): void {
    // Return any unconsumed scratch blocks (only possible on exception before rollback) — NEVER leak!
    if (this.commitScratchBlocks.length > 0) {
      this.reservedBlocks.push(...this.commitScratchBlocks)
      this.commitScratchBlocks = []
    }
    this.serializingMetadata = false
  }

  private replenishMetadataReserve(
    targetUsableCount: number,
    maxBlocks: bigint,
    block: AllocateBlockOptions,
  ): number {
    if (this.serializingMetadata) return 0
    let added = 0
    while (this.countUsableReserved(block.excludeExtents) < targetUsableCount) {
      if (this.liveAllocatedBlocks >= maxBlocks) break
      try {
        const pbn = this.allocatePbn(block, maxBlocks, maxBlocks)
        this.reservedBlocks.push(pbn)
        this.dirtyTrees = true
        added++
      } catch (err) {
        if (err instanceof VfsErrnoError && err.errno === Errno.ENOSPC) break
        throw err
      }
    }
    return added
  }

  private popCommitScratch(excludeExtents?: ReadonlySet<number>): bigint | undefined {
    for (let i = this.commitScratchBlocks.length - 1; i >= 0; i--) {
      const pbn = this.commitScratchBlocks[i]!
      if (!this.isUsableReserved(pbn, excludeExtents)) continue
      this.commitScratchBlocks.splice(i, 1)
      return pbn
    }
    return undefined
  }

  private popFreeBlock(
    preferredGroup: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    requireSameGroup: boolean,
    requireWritten = false,
  ): bigint | undefined {
    for (let i = 0; i < this.freeIntervals.length; i++) {
      const iv = this.freeIntervals[i]!
      const extId = unpackPbn(iv.startPbn).extent
      if (excludeExtents?.has(extId)) continue
      const extRec = this.extents.get(extId)
      if (extRec?.state === EXTENT_STATE_RECLAIMING) continue
      const extGroup = extRec?.localityGroup ?? EXTENT_GROUP_METADATA
      if (requireSameGroup && extGroup !== preferredGroup) continue
      if (requireWritten && !this.isWritten(iv.startPbn)) continue
      const pbn = iv.startPbn
      if (iv.blockCount === 1n) {
        this.freeIntervals.splice(i, 1)
      } else {
        this.freeIntervals[i] = { startPbn: pbn + 1n, blockCount: iv.blockCount - 1n }
      }
      this.totalFreeBlocks--
      this.recordPoppedFreePbn(pbn)
      return pbn
    }
    return undefined
  }

  private allocateByBump(
    group: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    maxBlocks: bigint,
    separateGroups: boolean,
  ): bigint {
    if (this.allocatedBlocks >= maxBlocks) {
      throw new VfsErrnoError(Errno.ENOSPC, "Diskfs physical storage capacity reached")
    }
    const targetExt = this.pickActiveExtentForGroup(group, excludeExtents, separateGroups)
    return this.bumpInExtent(targetExt, group)
  }

  private pickActiveExtentForGroup(
    group: ExtentLocalityGroup,
    excludeExtents: ReadonlySet<number> | undefined,
    separateGroups: boolean,
  ): number {
    const preferred =
      group === EXTENT_GROUP_DATA && separateGroups ? this.activeDataExtent : this.activeMetaExtent
    if (preferred >= 0 && this.canBumpExtent(preferred, excludeExtents)) return preferred
    for (const rec of this.listExtents()) {
      if (rec.state !== EXTENT_STATE_ACTIVE) continue
      if (excludeExtents?.has(rec.extentId)) continue
      if (separateGroups && (rec.localityGroup ?? EXTENT_GROUP_METADATA) !== group) continue
      if (this.canBumpExtent(rec.extentId, excludeExtents)) return rec.extentId
    }
    let next = this.nextExtentId
    while (excludeExtents?.has(next) || this.extents.has(next)) next++
    return next
  }

  private canBumpExtent(extentId: number, excludeExtents?: ReadonlySet<number>): boolean {
    if (excludeExtents?.has(extentId)) return false
    const rec = this.extents.get(extentId)
    if (rec && rec.state !== EXTENT_STATE_ACTIVE) return false
    const cursor = this.extentCursors.get(extentId) ?? 0
    return cursor < BLOCKS_PER_EXTENT
  }

  private bumpInExtent(extentId: number, group: ExtentLocalityGroup): bigint {
    this.registerExtent(extentId, group)
    this.recordExtentBeforeMutation(extentId)
    const cursor = this.extentCursors.get(extentId) ?? 0
    const pbn = packPbn({ extent: extentId, block: cursor })
    this.extentCursors.set(extentId, cursor + 1)
    const rec = this.extents.get(extentId)!
    this.extents.set(extentId, { ...rec, allocatedBlocks: cursor + 1 })
    this.allocatedBlocks++
    if (pbn + 1n > this.highWaterMark) this.highWaterMark = pbn + 1n
    if (extentId >= this.nextExtentId) this.nextExtentId = extentId + 1
    if (group === EXTENT_GROUP_DATA) this.activeDataExtent = extentId
    else this.activeMetaExtent = extentId
    this.dirtyTrees = true
    return pbn
  }

  private addFree(startPbn: bigint, blockCount: bigint): void {
    this.totalFreeBlocks += insertFreeInterval(this.freeIntervals, startPbn, blockCount)
  }

  private subtractFreeRange(rangeStart: bigint, rangeEnd: bigint): void {
    const next: FreeIntervalRecord[] = []
    let total = 0n
    for (const iv of this.freeIntervals) {
      const ivEnd = iv.startPbn + iv.blockCount
      if (ivEnd <= rangeStart || iv.startPbn >= rangeEnd) {
        next.push(iv)
        total += iv.blockCount
        continue
      }
      if (iv.startPbn < rangeStart) {
        const count = rangeStart - iv.startPbn
        next.push({ startPbn: iv.startPbn, blockCount: count })
        total += count
      }
      if (ivEnd > rangeEnd) {
        const count = ivEnd - rangeEnd
        next.push({ startPbn: rangeEnd, blockCount: count })
        total += count
      }
    }
    this.freeIntervals = next
    this.totalFreeBlocks = total
  }

  private recomputePhysicalTotals(minAllocated: bigint, minHwm: bigint): void {
    let total = 0n
    let maxPbn = 0n
    for (const [extId, count] of this.extentCursors) {
      total += BigInt(count)
      if (count <= 0) continue
      const end = packPbn({ extent: extId, block: count - 1 }) + 1n
      if (end > maxPbn) maxPbn = end
    }
    this.allocatedBlocks = total > minAllocated ? total : minAllocated
    this.highWaterMark = maxPbn > minHwm ? maxPbn : minHwm
  }

  private recomputeHighWaterMark(): void {
    let maxPbn = 0n
    for (const [extId, count] of this.extentCursors) {
      if (count <= 0) continue
      const end = packPbn({ extent: extId, block: count - 1 }) + 1n
      if (end > maxPbn) maxPbn = end
    }
    this.highWaterMark = maxPbn
  }
}

function mergePoppedFreeIntoParent(
  parent: AllocatorSavepoint,
  childPbns: readonly bigint[] | undefined,
): void {
  if (!childPbns || childPbns.length === 0) return
  if (!parent.poppedFreePbns) {
    parent.poppedFreePbns = childPbns.slice()
    return
  }
  for (const pbn of childPbns) parent.poppedFreePbns.push(pbn)
}

function mergeSavedExtentsIntoParent(
  parent: AllocatorSavepoint,
  childExtents: Map<number, SavedExtentEntry> | undefined,
): void {
  if (!childExtents) return
  if (!parent.prevExtents) {
    parent.prevExtents = new Map(childExtents)
    return
  }
  for (const [extId, saved] of childExtents) {
    if (!parent.prevExtents.has(extId)) parent.prevExtents.set(extId, saved)
  }
}

function mergeSavepointIntoParent(parent: AllocatorSavepoint, child: AllocatorSavepoint): void {
  mergePoppedFreeIntoParent(parent, child.poppedFreePbns)
  mergeSavedExtentsIntoParent(parent, child.prevExtents)
}

/**
 * Read a saved tree of runs. Commits only ever save runs that lie inside one extent and share no
 * block, and allocating relies on both, so a tree with any other run is corrupt.
 */
async function loadRuns(
  btree: CowBTree,
  root: PhysicalRef,
  tag: typeof KeyTag.FREE_INTERVAL | typeof KeyTag.RESERVED_INTERVAL,
): Promise<FreeIntervalRecord[]> {
  const runs: FreeIntervalRecord[] = []
  let previousEnd = 0n
  // In stored order: a scan by key would pass over an entry that is not in its place.
  await btree.visitAllNodes(root, (_ref, entries = []) => {
    for (const entry of entries) {
      const startPbn = decodeU64Key(entry.key, tag)
      const blockCount = decodeFreeIntervalCount(entry.value)
      if (BigInt(unpackPbn(startPbn).block) + blockCount > BLOCKS_PER_EXTENT_BIG) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Free interval runs past its extent")
      }
      if (startPbn < previousEnd) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Free intervals overlap")
      }
      previousEnd = startPbn + blockCount
      runs.push({ startPbn, blockCount })
    }
  })
  return runs
}

/**
 * Where the first run ending at or after `pbn` is. The runs are sorted and do not overlap, so their
 * ends are in order too and the place can be found by halving. A fragmented volume has thousands of
 * runs, and mounting and collecting insert that many.
 */
function firstEndingAtOrAfter(runs: readonly FreeIntervalRecord[], pbn: bigint): number {
  let low = 0
  let high = runs.length
  while (low < high) {
    const middle = (low + high) >>> 1
    const run = runs[middle]!
    if (run.startPbn + run.blockCount < pbn) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Add free blocks to `runs`, which stay sorted and apart. Runs that touch or overlap become one,
 * except that touching runs of two extents stay separate. Returns how many blocks were not free yet.
 */
export function insertFreeInterval(
  runs: FreeIntervalRecord[],
  startPbn: bigint,
  blockCount: bigint,
): bigint {
  if (blockCount <= 0n) return 0n
  const { extent } = unpackPbn(startPbn)
  let start = startPbn
  let end = startPbn + blockCount
  let index = firstEndingAtOrAfter(runs, start)
  let merged = 0n
  while (index < runs.length) {
    const run = runs[index]!
    const runEnd = run.startPbn + run.blockCount
    if (run.startPbn > end) break
    const sameExtent = unpackPbn(run.startPbn).extent === extent
    if (!sameExtent && runEnd === start) {
      index++
      continue
    }
    if (!sameExtent && run.startPbn === end) break
    if (run.startPbn < start) start = run.startPbn
    if (runEnd > end) end = runEnd
    merged += run.blockCount
    runs.splice(index, 1)
  }
  runs.splice(index, 0, { startPbn: start, blockCount: end - start })
  return end - start - merged
}

function compareBigint(a: bigint, b: bigint): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function coalescePbnsToIntervals(pbns: readonly bigint[]): FreeIntervalRecord[] {
  if (pbns.length === 0) return []
  const sorted = pbns.toSorted(compareBigint)
  const out: FreeIntervalRecord[] = []
  let start = sorted[0]!
  let count = 1n
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    if (cur === start + count - 1n) continue
    const sameExt = unpackPbn(cur).extent === unpackPbn(start).extent
    if (sameExt && cur === start + count) {
      count++
      continue
    }
    out.push({ startPbn: start, blockCount: count })
    start = cur
    count = 1n
  }
  out.push({ startPbn: start, blockCount: count })
  return out
}

function buildReservedEntries(pbns: readonly bigint[]): BTreeEntry[] {
  return coalescePbnsToIntervals(pbns).map((iv) => ({
    key: encodeU64Key(KeyTag.RESERVED_INTERVAL, iv.startPbn),
    value: encodeFreeIntervalCount(iv.blockCount),
  }))
}
