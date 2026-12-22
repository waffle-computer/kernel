import { Errno, VfsErrnoError } from "../errno.js"
import { BLOCK_SIZE, type ContentRoot, type InodeId } from "../types.js"
import type { AllocatorRestoreOptions } from "./allocator.js"
import { CowBTree } from "./btree.js"
import { decodeFileBlock, type DiskInode } from "./codec.js"
import { NULL_PBN, NULL_PHYSICAL_REF, type PhysicalRef } from "./format.js"
import { encodeFileBlockKey, validateDiskfsKey } from "./keys.js"

const OPEN_VERSION_SEQ_BITS = 16n
const MAX_OPEN_VERSION_SEQ = (1n << OPEN_VERSION_SEQ_BITS) - 1n
const OPEN_VERSION_TAG_MASK = (1n << 48n) - 1n

export interface OpenVersionCounter {
  tag: bigint
  seq: bigint
}

function randomOpenVersionTag(): bigint {
  const buf = new Uint8Array(6)
  crypto.getRandomValues(buf)
  let tag = 0n
  for (let i = 0; i < buf.length; i++) {
    tag = (tag << 8n) | BigInt(buf[i]!)
  }
  return tag === 0n ? 1n : tag
}

export function createOpenVersionCounter(): OpenVersionCounter {
  return { tag: randomOpenVersionTag(), seq: 0n }
}

/**
 * Mint a 64-bit content/metadata version from a per-open 48-bit CSPRNG starting tag and
 * never-rolled-back monotonic sequence counter. Rollover advances `tag` deterministically
 * (strict in-open non-reuse for (2^48 - 1) * 65,535 mints, skipping tag 0), while independent
 * crash reopens draw fresh 48-bit CSPRNG starting tags and already-committed durable
 * `EntryVersion` tokens stay unchanged across clean reopens.
 */
export function mintOpenVersion(counter: OpenVersionCounter, current: bigint): bigint {
  const step = (): bigint => {
    if (counter.seq >= MAX_OPEN_VERSION_SEQ) {
      const nextTag = (counter.tag + 1n) & OPEN_VERSION_TAG_MASK
      counter.tag = nextTag === 0n ? 1n : nextTag
      counter.seq = 0n
    }
    counter.seq += 1n
    return (counter.tag << OPEN_VERSION_SEQ_BITS) | counter.seq
  }
  const next = step()
  return next === current ? step() : next
}

const EMPTY_PENDING_BLOCKS: ReadonlyMap<bigint, Uint8Array> = new Map()

/**
 * Copy-on-write pending-block table shared with active block-backed revision pins.
 * Concurrent pins borrow the underlying `Map` directly in O(1); the table forks only when a
 * mutation or eviction runs while at least one active pin still references the current `Map`.
 */
export class PendingBlockStore implements ReadonlyMap<bigint, Uint8Array> {
  private map = new Map<bigint, Uint8Array>()
  private pins = 0
  /**
   * The blocks of the epoch whose barrier is in flight. They stay readable here until the barrier
   * lands, and are never rewritten or spilled meanwhile.
   */
  private readonly frozen = new Set<bigint>()
  /** Dropped blocks a revision named at the time. They stay allocated, and nothing else lists them. */
  private withheld = new Set<bigint>()

  get size(): number {
    return this.map.size
  }

  /** Resident unfrozen blocks (data and working tree pages) in O(1), excluding the frozen epoch. */
  get unfrozenCount(): number {
    return this.map.size - this.frozen.size
  }

  /** The underlying immutable-while-pinned map reference (for snapshot sharing tests). */
  get currentSnapshot(): ReadonlyMap<bigint, Uint8Array> {
    return this.map
  }

  /** Number of active revisions directly referencing the current map. */
  get activePinCount(): number {
    return this.pins
  }

  get(pbn: bigint): Uint8Array | undefined {
    return this.map.get(pbn)
  }

  has(pbn: bigint): boolean {
    return this.map.has(pbn)
  }

  keys(): MapIterator<bigint> {
    return this.map.keys()
  }

  values(): MapIterator<Uint8Array> {
    return this.map.values()
  }

  entries(): MapIterator<[bigint, Uint8Array]> {
    return this.map.entries()
  }

  [Symbol.iterator](): MapIterator<[bigint, Uint8Array]> {
    return this.map[Symbol.iterator]()
  }

  forEach(
    callbackfn: (value: Uint8Array, key: bigint, map: ReadonlyMap<bigint, Uint8Array>) => void,
    thisArg?: unknown,
  ): void {
    this.map.forEach((value, key) => callbackfn.call(thisArg, value, key, this))
  }

  isFrozen(pbn: bigint): boolean {
    return this.frozen.has(pbn)
  }

  /**
   * The epoch that holds every block here now waits for its barrier. The blocks withheld until now
   * count as its garbage, which GC collects.
   */
  freeze(): void {
    for (const pbn of this.map.keys()) this.frozen.add(pbn)
    this.withheld.clear()
  }

  unfrozenPbns(): bigint[] {
    const pbns = Array.from(this.map.keys())
    return this.frozen.size === 0 ? pbns : pbns.filter((pbn) => !this.frozen.has(pbn))
  }

  /** The barrier landed, and the disk holds the frozen blocks. */
  evictFrozen(onEvict: (pbn: bigint, bytes: Uint8Array) => void): void {
    this.evict(this.frozen, onEvict)
    this.frozen.clear()
  }

  pinSnapshot(): ReadonlyMap<bigint, Uint8Array> | undefined {
    if (this.map.size === 0) return undefined
    this.pins++
    return this.map
  }

  releaseSnapshot(snapshot: ReadonlyMap<bigint, Uint8Array>): void {
    if (snapshot === this.map) this.pins--
  }

  mutable(): Map<bigint, Uint8Array> {
    if (this.pins > 0) {
      this.map = new Map(this.map)
      this.pins = 0
    }
    return this.map
  }

  set(pbn: bigint, bytes: Uint8Array): void {
    this.mutable().set(pbn, bytes)
  }

  clear(): void {
    this.frozen.clear()
    this.withheld.clear()
    if (this.pins > 0) {
      this.map = new Map()
      this.pins = 0
      return
    }
    this.map.clear()
  }

  evict(
    pbns: ReadonlySet<bigint> | readonly bigint[],
    onEvict: (pbn: bigint, bytes: Uint8Array) => void,
  ): void {
    if (this.pins > 0) {
      this.evictShared(pbns instanceof Set ? pbns : new Set(pbns), onEvict)
      return
    }
    for (const pbn of pbns) {
      const bytes = this.map.get(pbn)
      if (bytes) onEvict(pbn, bytes)
      this.map.delete(pbn)
    }
  }

  /**
   * Forget `dropped`, which no root names. Lists the blocks that may be allocated again: those that
   * no revision in `pinned` names either, with the ones an earlier drop withheld for a revision
   * that closed since.
   */
  drop(
    dropped: readonly bigint[],
    pinned: ReadonlySet<bigint>,
    onEvict: (pbn: bigint) => void,
  ): readonly bigint[] {
    this.evict(dropped, onEvict)
    const candidates = Array.from(this.withheld).concat(dropped)
    this.withheld = new Set(candidates.filter((pbn) => pinned.has(pbn)))
    return candidates.filter((pbn) => !pinned.has(pbn))
  }

  private evictShared(
    evicted: ReadonlySet<bigint>,
    onEvict: (pbn: bigint, bytes: Uint8Array) => void,
  ): void {
    const next = new Map<bigint, Uint8Array>()
    for (const [pbn, bytes] of this.map) {
      if (evicted.has(pbn)) {
        onEvict(pbn, bytes)
        continue
      }
      next.set(pbn, bytes)
    }
    this.map = next
    this.pins = 0
  }
}

/** Read-only lease over one file revision, including uncommitted blocks it references. */
export interface PinnedDiskRevision {
  readonly inode: InodeId
  readonly size: bigint
  readonly contentVersion: string
  readonly inlineData: Uint8Array | undefined
  readonly fileBlocksRoot: PhysicalRef
  /** Snapshot of uncommitted pending blocks referenced by this revision if captured before sync. */
  readonly pinnedPending: ReadonlyMap<bigint, Uint8Array>
  readonly btree: CowBTree | undefined
  readonly minAllocatedBlocks: bigint
  readonly minHighWaterMark: bigint
}

interface PinDiskRevisionInput {
  readonly node: DiskInode
  readonly contentVersion: string
  readonly fileBlocksRoot: PhysicalRef
  /** Returns an immutable CoW snapshot of pending blocks when a block-backed revision needs one. */
  pinPendingBlocks(): ReadonlyMap<bigint, Uint8Array> | undefined
  readonly minAllocatedBlocks: bigint
  readonly minHighWaterMark: bigint
  /** The volume's live tree. The pin borrows its identity-matched decoded nodes. */
  readonly liveTree: CowBTree
  readRawBlock(pbn: bigint, pinnedPending: ReadonlyMap<bigint, Uint8Array>): Promise<Uint8Array>
}

type ReadPinnedDataBlock = (
  ref: PhysicalRef,
  pinnedPending: ReadonlyMap<bigint, Uint8Array>,
) => Promise<Uint8Array>

/** Snapshot the file revision; block-backed pins borrow an immutable CoW pending-block snapshot. */
function pinDiskRevision(input: PinDiskRevisionInput): PinnedDiskRevision {
  const { node } = input
  if (node.inlineData !== undefined) {
    return {
      inode: node.ino,
      size: node.size,
      contentVersion: input.contentVersion,
      inlineData: new Uint8Array(node.inlineData),
      fileBlocksRoot: NULL_PHYSICAL_REF,
      pinnedPending: EMPTY_PENDING_BLOCKS,
      btree: undefined,
      minAllocatedBlocks: 0n,
      minHighWaterMark: 0n,
    }
  }
  const pinnedPending =
    input.fileBlocksRoot.pbn === NULL_PBN
      ? EMPTY_PENDING_BLOCKS
      : (input.pinPendingBlocks() ?? EMPTY_PENDING_BLOCKS)
  const btree = new CowBTree(
    {
      readNode: (ref) => input.readRawBlock(ref.pbn, pinnedPending),
      allocateAndWriteNode: async () => {
        throw new VfsErrnoError(Errno.EROFS, "Pinned revision tree is read-only")
      },
      nextIncarnation: () => 0n,
    },
    { maxCachedPages: 32, borrowFrom: input.liveTree, validateKey: validateDiskfsKey },
  )
  return {
    inode: node.ino,
    size: node.size,
    contentVersion: input.contentVersion,
    inlineData: undefined,
    fileBlocksRoot: input.fileBlocksRoot,
    pinnedPending,
    btree,
    minAllocatedBlocks: input.minAllocatedBlocks,
    minHighWaterMark: input.minHighWaterMark,
  }
}

async function readPinnedRevisionPage(
  pinned: PinnedDiskRevision,
  pageIdx: bigint,
  readDataBlock: ReadPinnedDataBlock,
): Promise<Uint8Array> {
  if (pinned.inlineData !== undefined) {
    const out = new Uint8Array(BLOCK_SIZE)
    if (pageIdx === 0n) out.set(pinned.inlineData, 0)
    return out
  }
  if (!pinned.btree) return new Uint8Array(BLOCK_SIZE)
  const rawRef = await pinned.btree.get(
    pinned.fileBlocksRoot,
    encodeFileBlockKey(pinned.inode, pageIdx),
  )
  if (!rawRef) return new Uint8Array(BLOCK_SIZE)
  return new Uint8Array(await readDataBlock(decodeFileBlock(rawRef).ref, pinned.pinnedPending))
}

/**
 * Page reads in flight per revision token. A revision released while reads are in flight stays
 * pinned, so collections trace it and rollback preserves it, until the last of them settles.
 */
class RevisionReadHolds {
  private readonly inFlight = new Map<bigint, number>()
  private readonly releasedWhileReading = new Set<bigint>()
  private readonly drop: (token: bigint) => void

  /** `drop` unpins a released revision once no read holds it. */
  constructor(drop: (token: bigint) => void) {
    this.drop = drop
  }

  /** Run one read; a revision already released (even if still pinned) admits no new reads. */
  async run<T>(token: bigint, read: () => Promise<T>): Promise<T> {
    if (this.releasedWhileReading.has(token)) {
      throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active")
    }
    this.inFlight.set(token, (this.inFlight.get(token) ?? 0) + 1)
    try {
      return await read()
    } finally {
      this.end(token)
    }
  }

  /** Release a revision: drop it now, or once the reads holding it finish. */
  release(token: bigint): void {
    if (this.releasedWhileReading.has(token)) return
    if (!this.inFlight.has(token)) return this.drop(token)
    this.releasedWhileReading.add(token)
  }

  private end(token: bigint): void {
    const remaining = (this.inFlight.get(token) ?? 1) - 1
    if (remaining > 0) {
      this.inFlight.set(token, remaining)
      return
    }
    this.inFlight.delete(token)
    if (this.releasedWhileReading.delete(token)) this.drop(token)
  }

  clear(): void {
    this.inFlight.clear()
    this.releasedWhileReading.clear()
  }
}

/** The file revisions a volume keeps readable, each until its lease and the reads on it end. */
export class DiskRevisions {
  /** Every revision a collection traces and a rollback preserves, by token. */
  readonly pinned: ReadonlyMap<bigint, PinnedDiskRevision>
  private readonly revisions = new Map<bigint, PinnedDiskRevision>()
  private readonly reads = new RevisionReadHolds((token) => this.drop(token))
  private readonly dropped: (revision: PinnedDiskRevision) => void
  private nextToken = 1n
  /** Inline revisions hold copied bytes and need no tree or block pin. */
  private blockBackedCount = 0

  /** `dropped` hears of each revision nothing holds anymore. */
  constructor(dropped: (revision: PinnedDiskRevision) => void) {
    this.pinned = this.revisions
    this.dropped = dropped
  }

  /** Whether any revision reads blocks rather than copied bytes. */
  get blockBacked(): boolean {
    return this.blockBackedCount > 0
  }

  /**
   * Whether a revision may read `pbn`, a block that waits to be saved. A revision reads only blocks
   * that existed when it was pinned, and its snapshot lists all of those that waited then. One that
   * was saved by then never waits again, and its place goes to no other block while a revision
   * names it. So a block in no snapshot is newer than every revision.
   */
  reachesWaiting(pbn: bigint): boolean {
    for (const { pinnedPending } of this.revisions.values()) {
      if (pinnedPending.has(pbn)) return true
    }
    return false
  }

  /** Pin a file's current content; the token names it. */
  pin(input: PinDiskRevisionInput): bigint {
    const token = this.nextToken++
    const revision = pinDiskRevision(input)
    this.revisions.set(token, revision)
    if (revision.btree !== undefined) this.blockBackedCount++
    return token
  }

  /** End a revision's lease; reads in flight keep it pinned until they settle. */
  release(token: bigint): void {
    if (this.revisions.has(token)) this.reads.release(token)
  }

  holds(inode: InodeId): boolean {
    for (const revision of this.revisions.values()) if (revision.inode === inode) return true
    return false
  }

  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
    readDataBlock: ReadPinnedDataBlock,
  ): Promise<readonly Uint8Array[]> {
    return this.reads.run(revision.revisionToken, async () => {
      const pinned = this.revisions.get(revision.revisionToken)
      if (!pinned || pinned.inode !== revision.inode) {
        throw new VfsErrnoError(Errno.ESTALE, "Revision lease is not active")
      }
      const out: Uint8Array[] = []
      for (let i = 0; i < pageCount; i++) {
        out.push(await readPinnedRevisionPage(pinned, startPage + BigInt(i), readDataBlock))
      }
      return out
    })
  }

  /** What a rollback must keep: `epochAllocated` are the blocks no durable root names yet. */
  restoreOptions(epochAllocated: readonly ReadonlySet<bigint>[]): AllocatorRestoreOptions {
    let minAllocatedBlocks = 0n
    let minHighWaterMark = 0n
    for (const revision of this.revisions.values()) {
      if (revision.minAllocatedBlocks > minAllocatedBlocks) {
        minAllocatedBlocks = revision.minAllocatedBlocks
      }
      if (revision.minHighWaterMark > minHighWaterMark) minHighWaterMark = revision.minHighWaterMark
    }
    return {
      preserveHighWater: this.blockBacked,
      minAllocatedBlocks,
      minHighWaterMark,
      pinnedPbns: this.pinnedPbns(epochAllocated),
    }
  }

  clear(): void {
    this.revisions.clear()
    this.blockBackedCount = 0
    this.reads.clear()
  }

  /**
   * PBNs rollback must never return to the allocator. With any block-backed lease this also covers
   * every block allocated in the uncommitted epoch, including blocks already flushed to disk.
   */
  private pinnedPbns(epochAllocated: readonly ReadonlySet<bigint>[]): Set<bigint> {
    const out = this.pinnedPendingPbns()
    if (!this.blockBacked) return out
    for (const owned of epochAllocated) for (const pbn of owned) out.add(pbn)
    return out
  }

  /** Blocks some revision kept a copy of while no commit held them. */
  pinnedPendingPbns(): Set<bigint> {
    const out = new Set<bigint>()
    const pending = new Set(Array.from(this.revisions.values(), (one) => one.pinnedPending))
    for (const blocks of pending) for (const pbn of blocks.keys()) out.add(pbn)
    return out
  }

  private drop(token: bigint): void {
    const revision = this.revisions.get(token)
    if (!revision) return
    this.revisions.delete(token)
    if (revision.btree !== undefined) this.blockBackedCount--
    this.dropped(revision)
  }
}
