import { Errno, VfsErrnoError } from "../../errno.js"
import { BLOCK_SIZE } from "../../types.js"
import type { DiskfsAllocator } from "../allocator.js"
import {
  EXTENT_GROUP_DATA,
  EXTENT_GROUP_METADATA,
  EXTENT_STATE_ACTIVE,
  type ExtentLocalityGroup,
} from "../codec.js"
import { crc32 } from "../crc32.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../disk.js"
import type { PhysicalRef } from "../format.js"
import { noteBlockChange, type OpUndoLog } from "../op-undo.js"
import { compareWriteItems } from "../public-ops.js"
import { sortedPendingWriteItems, writeDiskItems } from "../read-helpers.js"
import type { PendingBlockStore } from "../revision-pins.js"

export interface EpochBlocksHost {
  readonly disk: ExtentDisk
  readonly allocator: DiskfsAllocator
  readonly pending: PendingBlockStore
  readonly maxBlocks: bigint
  /** How many blocks may be in use now; recovery and commits reach further than operations. */
  blockLimit(): bigint
  /** Whether the site may have no room for longer extents. */
  siteIsFull(): boolean
  nextIncarnation(): bigint
  /** Whether no read and no revision can reach this page, which waits in the working epoch. */
  isPrivatePage(pbn: bigint): boolean
  /** The operation allocated a tree page, or is about to rewrite one in place. */
  noteOpPage(pbn: bigint): void
  noteRewrite(pbn: bigint): void
  /** A block got new contents, so what a cache holds for it is stale. */
  dropCached(pbn: bigint): void
  cacheWritten(pbn: bigint, bytes: Uint8Array): void
  syncDiskFault(): void
}

/**
 * Gives each new block of the working epoch its place on disk, and keeps it in memory until it is
 * written: with the commit, or earlier when a stage spills. Knows which blocks no commit has landed
 * yet, so a rollback can take back exactly those.
 */
export class EpochBlocks {
  /** The running operation's undo log. */
  undo: OpUndoLog | undefined
  /** Every block allocated since the last freeze, including ones a stage spill already wrote. */
  private allocated = new Set<bigint>()
  /** The same for the epoch whose root barrier is in flight. */
  private frozen = new Set<bigint>()
  /** Extents physically created on disk (never removed on rollback). */
  private readonly provisioned = new Set<number>()

  constructor(private readonly host: EpochBlocksHost) {}

  /** Blocks no landed commit holds. */
  get uncommitted(): readonly ReadonlySet<bigint>[] {
    return [this.frozen, this.allocated]
  }

  /** Whether the next commit would be the first to hold this block. */
  isNew(pbn: bigint): boolean {
    return this.allocated.has(pbn)
  }

  /** These blocks were undone or dropped before any commit. */
  forget(pbns: Iterable<bigint>): void {
    for (const pbn of pbns) this.allocated.delete(pbn)
  }

  /** The working tree and the pinned revisions have both let these blocks go. */
  release(pbns: readonly bigint[]): void {
    this.forget(pbns)
    this.host.allocator.freeUncommitted(pbns)
  }

  /** Which pending blocks can move into gaps in the files the disk already has. */
  blocksToMove(): ReadonlySet<bigint> {
    return this.host.allocator.blocksToMove(this.host.pending.keys())
  }

  forgetAll(): void {
    this.allocated.clear()
  }

  freeze(): void {
    this.host.pending.freeze()
    this.frozen = this.allocated
    this.allocated = new Set()
  }

  /** The frozen epoch landed: its blocks are committed, and memory need not hold them. */
  landed(): void {
    this.host.pending.evictFrozen((pbn, bytes) => this.host.cacheWritten(pbn, bytes))
    this.frozen = new Set()
  }

  /** The frozen epoch failed: its blocks belong to the rollback again. */
  unfreeze(): void {
    for (const pbn of this.frozen) this.allocated.add(pbn)
    this.frozen = new Set()
  }

  noteExtent(extentId: number): void {
    this.provisioned.add(extentId)
  }

  noteReclaimedExtent(extentId: number): void {
    this.provisioned.delete(extentId)
  }

  /** Unprovisioned active extents that already have allocated blocks. */
  private unprovisionedExtents(): number[] {
    const missing: number[] = []
    for (const { extentId, state, allocatedBlocks } of this.host.allocator.listExtents()) {
      if (state !== EXTENT_STATE_ACTIVE || allocatedBlocks === 0) continue
      if (this.provisioned.has(extentId)) continue
      missing.push(extentId)
    }
    return missing
  }

  /**
   * Make the files of extents that were added since the last write. That takes room on the site, so
   * it belongs to a commit, which may use the reserve, and not to the operation that needed them.
   */
  private async provisionExtentIds(extentIds: readonly number[]): Promise<void> {
    for (const extentId of extentIds) {
      await this.host.disk.provisionExtent(extentId)
      this.provisioned.add(extentId)
    }
  }

  private async writeItems(
    items: readonly ExtentWriteBatchItem[],
    createdByWrite: readonly number[],
  ): Promise<void> {
    const writeCreating = this.host.disk.writeBatchCreatingExtents
    if (createdByWrite.length === 0 || !writeCreating) {
      await writeDiskItems(this.host.disk, items, () => this.host.syncDiskFault())
      return
    }
    try {
      await writeCreating.call(this.host.disk, items, createdByWrite)
    } catch (err) {
      this.host.syncDiskFault()
      throw err
    }
    for (const extentId of createdByWrite) this.provisioned.add(extentId)
  }

  private reserve(group: ExtentLocalityGroup): bigint {
    return this.host.allocator.allocatePbn(
      { group, reuseFirst: this.host.siteIsFull() },
      this.host.blockLimit(),
      this.host.maxBlocks,
    )
  }

  /** Put `bytes` at a block this epoch allocated. */
  place(pbn: bigint, bytes: Uint8Array): void {
    this.allocated.add(pbn)
    this.setPending(pbn, bytes)
  }

  private setPending(pbn: bigint, bytes: Uint8Array): void {
    this.host.dropCached(pbn)
    const pending = this.host.pending.mutable()
    if (this.undo) noteBlockChange(this.undo, pbn, pending.get(pbn))
    pending.set(pbn, bytes)
  }

  /**
   * Only an op rewrites a page in place: one that waits in the working epoch, so no commit names it,
   * and that no read and no revision can reach.
   */
  canRewriteNode(pbn: bigint): boolean {
    const { pending } = this.host
    if (this.undo === undefined || !pending.has(pbn) || pending.isFrozen(pbn)) return false
    return this.host.isPrivatePage(pbn)
  }

  rewriteNode(pbn: bigint, bytes: Uint8Array, incarnation: bigint, crc: number): PhysicalRef {
    this.host.noteRewrite(pbn)
    this.setPending(pbn, bytes)
    return { pbn, incarnation, crc }
  }

  addNode(bytes: Uint8Array, incarnation: bigint, precomputedCrc?: number): PhysicalRef {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Allocated block must be 4 KiB")
    }
    const pbn = this.reserve(EXTENT_GROUP_METADATA)
    this.host.noteOpPage(pbn)
    const stored = precomputedCrc !== undefined ? bytes : new Uint8Array(bytes)
    this.place(pbn, stored)
    const crc = precomputedCrc ?? crc32(stored, 0, BLOCK_SIZE - 4)
    return { pbn, incarnation, crc }
  }

  async addData(bytes: Uint8Array, owned = false): Promise<PhysicalRef> {
    if (bytes.byteLength !== BLOCK_SIZE) {
      throw new VfsErrnoError(Errno.EINVAL, "Data block must be 4 KiB")
    }
    const pbn = this.reserve(EXTENT_GROUP_DATA)
    const stored = owned ? bytes : new Uint8Array(bytes)
    this.place(pbn, stored)
    const crc = crc32(stored, 0, BLOCK_SIZE)
    return { pbn, incarnation: this.host.nextIncarnation(), crc }
  }

  /**
   * Stage spill: writes this epoch's blocks early and drops them from memory. Frozen blocks belong to
   * the in-flight barrier. No commit holds these blocks yet, so the operation can still take them back.
   */
  async spill(): Promise<void> {
    const pbns = this.host.pending.unfrozenPbns()
    if (pbns.length === 0) return
    await this.write(pbns)
    this.host.pending.evict(pbns, (pbn, bytes) => {
      if (this.undo) noteBlockChange(this.undo, pbn, bytes)
      this.host.cacheWritten(pbn, bytes)
    })
  }

  /** Write `pbns`, or everything in memory, in disk order. */
  async write(pbns?: readonly bigint[]): Promise<void> {
    const items = sortedPendingWriteItems(this.host.pending, compareWriteItems, pbns)
    const unprovisioned = this.unprovisionedExtents()
    const canCreateOnWrite =
      unprovisioned.length > 0 && items.length > 0 && this.host.disk.writeBatchCreatingExtents
    const { createdByWrite, separate } = canCreateOnWrite
      ? partitionExtentsByItems(unprovisioned, items)
      : { createdByWrite: [] as number[], separate: unprovisioned }
    await this.provisionExtentIds(separate)
    await this.writeItems(items, createdByWrite)
    this.host.allocator.noteWritten(items.map(({ address }) => address))
  }
}

function partitionExtentsByItems(
  extentIds: readonly number[],
  items: readonly ExtentWriteBatchItem[],
): { readonly createdByWrite: number[]; readonly separate: number[] } {
  const writtenExtents = new Set(items.map(({ address }) => address.extent))
  const createdByWrite: number[] = []
  const separate: number[] = []
  for (const extentId of extentIds) {
    if (writtenExtents.has(extentId)) createdByWrite.push(extentId)
    else separate.push(extentId)
  }
  return { createdByWrite, separate }
}
