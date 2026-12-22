import { compareBytes } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { BLOCK_SIZE } from "../types.js"
import { crc32 } from "./crc32.js"
import {
  CorruptDiskError,
  NULL_PBN,
  NULL_PHYSICAL_REF,
  unpackPbn,
  type PhysicalRef,
  copyBytes,
  type ReadonlyBytes,
} from "./format.js"
import { hasKeyPrefix } from "./keys.js"
import { NodeReadAhead, type QueuedNode } from "./gc/node-read-ahead.js"
import { VfsErrorCode } from "../shared/error-code.js"

const NODE_MAGIC = 0x54504257 // "WBPT" little-endian
const NODE_HEADER_BYTES = 24
const NODE_CRC_OFFSET = BLOCK_SIZE - 4
const NODE_BODY_LIMIT = NODE_CRC_OFFSET - NODE_HEADER_BYTES
const NODE_MAGIC_OFFSET = 0
const NODE_KIND_OFFSET = 4
const NODE_LEVEL_OFFSET = 5
const NODE_COUNT_OFFSET = 6
const NODE_INCARNATION_OFFSET = 8
const NODE_USED_END_OFFSET = 16
const KIND_LEAF = 1
const KIND_INTERNAL = 2
const LEAF_ENTRY_HEADER_BYTES = 4
const LEAF_VALUE_LEN_OFFSET = 2
const INTERNAL_CHILD_HEADER_BYTES = 2
const REF_ENCODED_BYTES = 20 // pbn(8) + incarnation(8) + crc(4)
const REF_INCARNATION_OFFSET = 8
const REF_CRC_OFFSET = 16
const BYTE_MASK = 0xff
const SHIFT_BYTE_1 = 8
const SHIFT_BYTE_2 = 16
const SHIFT_BYTE_3 = 24
const WORD_BYTES = 4
const PBN_HIGH_WORD_OFFSET = 4
const PBN_HIGH_VALID_BITS = 11
const U32_MASK_BIGINT = 0xffff_ffffn
const U32_BITS_BIGINT = 32n
export const MAX_TREE_HEIGHT = 16

function writeU16Le(buf: Uint8Array, off: number, value: number): void {
  buf[off] = value & BYTE_MASK
  buf[off + 1] = (value >>> SHIFT_BYTE_1) & BYTE_MASK
}

function writeU32Le(buf: Uint8Array, off: number, value: number): void {
  buf[off] = value & BYTE_MASK
  buf[off + 1] = (value >>> SHIFT_BYTE_1) & BYTE_MASK
  buf[off + 2] = (value >>> SHIFT_BYTE_2) & BYTE_MASK
  buf[off + 3] = value >>> SHIFT_BYTE_3
}

function writeU64Le(buf: Uint8Array, off: number, value: bigint): void {
  writeU32Le(buf, off, Number(value & U32_MASK_BIGINT))
  writeU32Le(buf, off + WORD_BYTES, Number((value >> U32_BITS_BIGINT) & U32_MASK_BIGINT))
}

function readU16Le(buf: Uint8Array, off: number): number {
  return buf[off]! | (buf[off + 1]! << SHIFT_BYTE_1)
}

function readU32Le(buf: Uint8Array, off: number): number {
  return (
    (buf[off]! |
      (buf[off + 1]! << SHIFT_BYTE_1) |
      (buf[off + 2]! << SHIFT_BYTE_2) |
      (buf[off + 3]! << SHIFT_BYTE_3)) >>>
    0
  )
}

function readU64Le(buf: Uint8Array, off: number): bigint {
  const lo = BigInt(readU32Le(buf, off))
  const hi = BigInt(readU32Le(buf, off + WORD_BYTES))
  return (hi << U32_BITS_BIGINT) | lo
}

export interface BTreeEntry {
  readonly key: Uint8Array
  readonly value: Uint8Array
}

/** A cached leaf entry as `visitAllNodes` lends it: readable, not writable. */
export interface CachedBTreeEntry {
  readonly key: ReadonlyBytes
  readonly value: ReadonlyBytes
}

// Decoded nodes are immutable: writers build new nodes, and revision pins borrow these objects
// from the live tree's cache (`borrowFrom`), so every field and array here stays readonly.
interface LeafNode {
  readonly kind: "leaf"
  readonly level: 0
  readonly entries: readonly BTreeEntry[]
}

interface InternalChild {
  readonly key: Uint8Array // separator key (first key of child subtree)
  readonly ref: PhysicalRef
}

interface InternalNode {
  readonly kind: "internal"
  readonly level: number
  readonly children: readonly InternalChild[]
}

type BTreeNode = LeafNode | InternalNode

/** Which nodes of a tree `rewriteNodes` places anew. */
export interface NodeRewrite {
  moves(pbn: bigint): boolean
  /** Whether to look at a node and below it. */
  enter(pbn: bigint): boolean
  /** A leaf's new entries, or undefined if they stay the same. */
  updateLeaf?(entries: readonly BTreeEntry[]): Promise<BTreeEntry[] | undefined>
}

/** How `visitAllNodes` walks a tree. */
export type TreeWalkOptions = {
  /** Nodes to pass over, with everything below them. The walk adds the ones it visits. */
  readonly visitedNodes?: Set<bigint>
} & (
  | {
      readonly bypassCache?: false
      /** Skip a node, and everything below it, unless this answers true. */
      readonly enter?: (ref: PhysicalRef) => boolean
    }
  // A direct walk reads siblings ahead, before `enter` could refuse them.
  | { readonly bypassCache: boolean; readonly enter?: undefined }
)

export interface BTreeStorage {
  readNode(ref: PhysicalRef): Promise<Uint8Array>
  /** The nodes' pages from the disk itself, past every cache, in the order of `refs`. */
  readNodesDirect?(refs: readonly PhysicalRef[]): Promise<readonly Uint8Array[]>
  allocateAndWriteNode(
    bytes: Uint8Array,
    incarnation: bigint,
    precomputedCrc?: number,
  ): PhysicalRef | Promise<PhysicalRef>
  canUpdateNodeInPlace?(pbn: bigint): boolean
  updateNodeInPlace?(pbn: bigint, bytes: Uint8Array, incarnation: bigint, crc: number): PhysicalRef
  nextIncarnation(): bigint
}

function encodeLeafBody(page: Uint8Array, entries: readonly BTreeEntry[]): number {
  let pos = NODE_HEADER_BYTES
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const kLen = entry.key.byteLength
    const vLen = entry.value.byteLength
    const needed = LEAF_ENTRY_HEADER_BYTES + kLen + vLen
    if (pos + needed > NODE_CRC_OFFSET) {
      throw new VfsErrnoError(Errno.ERANGE, "B+tree leaf page overflow")
    }
    writeU16Le(page, pos, kLen)
    writeU16Le(page, pos + LEAF_VALUE_LEN_OFFSET, vLen)
    pos += LEAF_ENTRY_HEADER_BYTES
    page.set(entry.key, pos)
    pos += kLen
    page.set(entry.value, pos)
    pos += vLen
  }
  return pos
}

function encodeInternalBody(page: Uint8Array, children: readonly InternalChild[]): number {
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength)
  let pos = NODE_HEADER_BYTES
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!
    const kLen = child.key.byteLength
    const needed = INTERNAL_CHILD_HEADER_BYTES + kLen + REF_ENCODED_BYTES
    if (pos + needed > NODE_CRC_OFFSET) {
      throw new VfsErrnoError(Errno.ERANGE, "B+tree internal page overflow")
    }
    writeU16Le(page, pos, kLen)
    pos += INTERNAL_CHILD_HEADER_BYTES
    page.set(child.key, pos)
    pos += kLen
    view.setBigUint64(pos, child.ref.pbn, true)
    view.setBigUint64(pos + REF_INCARNATION_OFFSET, child.ref.incarnation, true)
    writeU32Le(page, pos + REF_CRC_OFFSET, child.ref.crc >>> 0)
    pos += REF_ENCODED_BYTES
  }
  return pos
}

function encodeBTreePageWithCrc(
  node: BTreeNode,
  incarnation: bigint,
): { readonly page: Uint8Array; readonly crc: number } {
  const page = new Uint8Array(BLOCK_SIZE)
  const isLeaf = node.kind === "leaf"
  writeU32Le(page, NODE_MAGIC_OFFSET, NODE_MAGIC)
  page[NODE_KIND_OFFSET] = isLeaf ? KIND_LEAF : KIND_INTERNAL
  page[NODE_LEVEL_OFFSET] = node.level
  writeU16Le(page, NODE_COUNT_OFFSET, isLeaf ? node.entries.length : node.children.length)
  writeU64Le(page, NODE_INCARNATION_OFFSET, incarnation)
  const pos = isLeaf ? encodeLeafBody(page, node.entries) : encodeInternalBody(page, node.children)
  writeU32Le(page, NODE_USED_END_OFFSET, pos)
  const checksum = crc32(page, 0, NODE_CRC_OFFSET)
  writeU32Le(page, NODE_CRC_OFFSET, checksum)
  return { page, crc: checksum }
}

/** Decode and verify a 4 KiB CoW B+tree page against its parent reference CRC and incarnation. */
function decodeBTreePage(
  page: Uint8Array,
  expected: PhysicalRef,
  validateKey?: (key: Uint8Array) => void,
): BTreeNode {
  if (page.byteLength !== BLOCK_SIZE) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree page is not 4 KiB")
  }
  const actualCrc = crc32(page, 0, NODE_CRC_OFFSET)
  const storedCrc = readU32Le(page, NODE_CRC_OFFSET)
  if (actualCrc !== storedCrc || actualCrc !== expected.crc >>> 0) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree page CRC mismatch")
  }
  if (readU32Le(page, NODE_MAGIC_OFFSET) !== NODE_MAGIC) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Invalid B+tree page magic")
  }
  const inc = readU64Le(page, NODE_INCARNATION_OFFSET)
  if (inc !== expected.incarnation) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree page incarnation mismatch")
  }
  const kind = page[NODE_KIND_OFFSET]
  const level = page[NODE_LEVEL_OFFSET]!
  const count = readU16Le(page, NODE_COUNT_OFFSET)
  const usedEnd = readU32Le(page, NODE_USED_END_OFFSET)
  if (usedEnd < NODE_HEADER_BYTES || usedEnd > NODE_CRC_OFFSET) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree page length out of bounds")
  }
  if (kind === KIND_LEAF) return decodeLeafBody(page, count, usedEnd, validateKey)
  if (kind === KIND_INTERNAL) return decodeInternalBody(page, level, count, usedEnd)
  throw new CorruptDiskError(VfsErrorCode.CorruptDisk, `Unknown B+tree node kind: ${kind}`)
}

function decodeLeafBody(
  page: Uint8Array,
  count: number,
  usedEnd: number,
  validateKey?: (key: Uint8Array) => void,
): LeafNode {
  const entries: BTreeEntry[] = []
  let pos = NODE_HEADER_BYTES
  for (let i = 0; i < count; i++) {
    if (pos + LEAF_ENTRY_HEADER_BYTES > usedEnd) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Truncated leaf header")
    }
    const kLen = readU16Le(page, pos)
    const vLen = readU16Le(page, pos + LEAF_VALUE_LEN_OFFSET)
    pos += LEAF_ENTRY_HEADER_BYTES
    if (pos + kLen + vLen > usedEnd) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Truncated leaf entry")
    }
    const key = page.slice(pos, pos + kLen)
    pos += kLen
    if (validateKey) validateKey(key)
    const value = page.slice(pos, pos + vLen)
    pos += vLen
    entries.push({ key, value })
  }
  return { kind: "leaf", level: 0, entries }
}

function decodeInternalBody(
  page: Uint8Array,
  level: number,
  count: number,
  usedEnd: number,
): InternalNode {
  // An empty tree has no root page, so a page without children would hide what was below it.
  if (count === 0) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Internal page has no children")
  }
  const view = new DataView(page.buffer, page.byteOffset, page.byteLength)
  const children: InternalChild[] = []
  let pos = NODE_HEADER_BYTES
  for (let i = 0; i < count; i++) {
    if (pos + INTERNAL_CHILD_HEADER_BYTES > usedEnd) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Truncated internal header")
    }
    const kLen = readU16Le(page, pos)
    pos += INTERNAL_CHILD_HEADER_BYTES
    if (pos + kLen + REF_ENCODED_BYTES > usedEnd) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "Truncated internal child")
    }
    const key = page.slice(pos, pos + kLen)
    pos += kLen
    const pbn = view.getBigUint64(pos, true)
    if (readU32Le(page, pos + PBN_HIGH_WORD_OFFSET) >>> PBN_HIGH_VALID_BITS !== 0) {
      unpackPbn(pbn)
    }
    const incarnation = view.getBigUint64(pos + REF_INCARNATION_OFFSET, true)
    const crc = readU32Le(page, pos + REF_CRC_OFFSET)
    pos += REF_ENCODED_BYTES
    children.push({ key, ref: { pbn, incarnation, crc } })
  }
  return { kind: "internal", level, children }
}

function leafSize(entries: readonly BTreeEntry[]): number {
  let bytes = 0
  for (const e of entries) bytes += 4 + e.key.byteLength + e.value.byteLength
  return bytes
}

function internalSize(children: readonly InternalChild[]): number {
  let bytes = 0
  for (const c of children) bytes += 2 + c.key.byteLength + REF_ENCODED_BYTES
  return bytes
}

function binarySearchLeaf(entries: readonly BTreeEntry[], key: Uint8Array): number {
  let lo = 0
  let hi = entries.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const cmp = compareBytes(entries[mid]!.key, key)
    if (cmp === 0) return mid
    if (cmp < 0) lo = mid + 1
    else hi = mid - 1
  }
  return ~lo
}

function findChildIndex(children: readonly InternalChild[], key: Uint8Array): number {
  let lo = 0
  let hi = children.length - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (compareBytes(children[mid]!.key, key) <= 0) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

/**
 * Evict the oldest entries of a full cache, 1/64 of its limit at a time. Finding the first live
 * entry of a `Map` steps over every one deleted before it, so evicting one by one repeats that.
 */
export function evictOldest(cache: Map<bigint, unknown>, limit: number): void {
  let left = Math.max(1, limit >> 6)
  for (const key of cache.keys()) {
    cache.delete(key)
    if (--left === 0) return
  }
}

interface CachedBTreeNode {
  readonly incarnation: bigint
  readonly crc: number
  readonly node: BTreeNode
  /** The cache clock when this entry last became the newest. */
  movedAt: number
}

interface ScanFrame {
  readonly children: readonly InternalChild[]
  index: number
}

interface InsertFrame {
  readonly ref: PhysicalRef
  readonly node: InternalNode
  readonly childIdx: number
}

/**
 * Copy-on-write B+tree over 4 KiB checksummed pages (Spec Section 6).
 * Every mutation returns a new immutable root reference; committed pages are never overwritten.
 */
export class CowBTree {
  private readonly cache = new Map<bigint, CachedBTreeNode>()
  private readonly maxCachedPages: number
  /** Counts the times an entry became the newest, so an entry's age is known without its place. */
  private cacheClock = 0

  private readonly borrowFrom: CowBTree | undefined
  private readonly validateKey: ((key: Uint8Array) => void) | undefined

  /**
   * `borrowFrom` names a live tree whose cached decoded nodes this read-only tree may share when
   * pbn, incarnation and CRC all match. The owner must not rewrite in place a page this tree names.
   */
  constructor(
    private readonly storage: BTreeStorage,
    options: {
      readonly maxCachedPages?: number
      readonly borrowFrom?: CowBTree
      readonly validateKey?: (key: Uint8Array) => void
    } = {},
  ) {
    this.maxCachedPages = Math.max(16, options.maxCachedPages ?? 512)
    this.borrowFrom = options.borrowFrom
    this.validateKey = options.validateKey
  }

  /** The cached node decoded from exactly `ref`, without touching LRU order. */
  private peekCachedNode(ref: PhysicalRef): BTreeNode | undefined {
    const cached = this.cache.get(ref.pbn)
    if (!cached) return undefined
    if (cached.incarnation !== ref.incarnation || cached.crc !== ref.crc >>> 0) return undefined
    return cached.node
  }

  clearCache(): void {
    this.cache.clear()
  }

  evictCachedPage(pbn: bigint): void {
    this.cache.delete(pbn)
  }

  async get(root: PhysicalRef, key: Uint8Array): Promise<Uint8Array | undefined> {
    const raw = await this.getRaw(root, key)
    return raw ? copyBytes(raw) : undefined
  }

  /** Read-only point lookup returning the cached entry slice directly without copying. */
  async getRaw(root: PhysicalRef, key: Uint8Array): Promise<ReadonlyBytes | undefined> {
    if (root.pbn === NULL_PBN) return undefined
    let curRef = root
    for (let depth = 0; depth < MAX_TREE_HEIGHT; depth++) {
      const node: BTreeNode = this.getCachedNode(curRef) ?? (await this.loadNodeFromStorage(curRef))
      if (node.kind === "leaf") {
        const idx = binarySearchLeaf(node.entries, key)
        return idx >= 0 ? node.entries[idx]!.value : undefined
      }
      const childIdx = findChildIndex(node.children, key)
      curRef = node.children[childIdx]!.ref
    }
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree exceeded maximum height")
  }

  /** Return direct child refs for an internal node (used for bounded batch metadata prefetch). */
  async listDirectChildRefs(ref: PhysicalRef): Promise<readonly PhysicalRef[]> {
    if (ref.pbn === NULL_PBN) return []
    const node = this.getCachedNode(ref) ?? (await this.loadNodeFromStorage(ref))
    if (node.kind === "leaf") return []
    return node.children.map((c) => c.ref)
  }

  /** Scan entries matching `prefix` (or all entries if prefix is empty) in canonical byte order. */
  async scanPrefix(
    root: PhysicalRef,
    prefix: Uint8Array,
    afterKey?: Uint8Array,
    limit = Number.MAX_SAFE_INTEGER,
  ): Promise<BTreeEntry[]> {
    const results: BTreeEntry[] = []
    await this.scanPrefixInto(root, prefix, afterKey, limit, results, true)
    return results
  }

  /**
   * Scan entries matching `prefix` lending cached leaf key/value slices directly without copying.
   * Callers must decode or copy anything that escapes and must never mutate the lent slices.
   */
  async scanPrefixBorrowed(
    root: PhysicalRef,
    prefix: Uint8Array,
    afterKey?: Uint8Array,
    limit = Number.MAX_SAFE_INTEGER,
  ): Promise<readonly CachedBTreeEntry[]> {
    const results: BTreeEntry[] = []
    await this.scanPrefixInto(root, prefix, afterKey, limit, results, false)
    return results
  }

  async put(root: PhysicalRef, key: Uint8Array, value: Uint8Array): Promise<PhysicalRef> {
    if (4 + key.byteLength + value.byteLength > NODE_BODY_LIMIT) {
      throw new VfsErrnoError(Errno.EINVAL, "B+tree entry exceeds single 4 KiB page limit")
    }
    if (root.pbn === NULL_PBN) {
      const leaf: LeafNode = {
        kind: "leaf",
        level: 0,
        entries: [{ key: new Uint8Array(key), value: new Uint8Array(value) }],
      }
      const written = this.writeNode(leaf)
      return written instanceof Promise ? await written : written
    }
    const path: InsertFrame[] = []
    let curRef = root
    let leaf: LeafNode | undefined
    while (leaf === undefined) {
      if (path.length >= MAX_TREE_HEIGHT) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree height overflow on insert")
      }
      const node: BTreeNode = this.getCachedNode(curRef) ?? (await this.loadNodeFromStorage(curRef))
      if (node.kind === "leaf") {
        leaf = node
        break
      }
      const childIdx = findChildIndex(node.children, key)
      path.push({ ref: curRef, node, childIdx })
      curRef = node.children[childIdx]!.ref
    }
    const rootLevel = path.length > 0 ? path[0]!.node.level : 0
    const leafSplit = this.writeInsertedLeaf(leaf, key, value, curRef.pbn)
    let split = leafSplit instanceof Promise ? await leafSplit : leafSplit
    for (let i = path.length - 1; i >= 0; i--) {
      const frame = path[i]!
      const nextChildren = frame.node.children.slice()
      nextChildren.splice(frame.childIdx, 1, ...split)
      const groups = partitionByBytes(nextChildren, internalChildSize, NODE_BODY_LIMIT)
      const packed = this.writeInternalGroups(frame.node.level, groups, frame.ref.pbn)
      split = packed instanceof Promise ? await packed : packed
    }
    if (split.length === 1) return split[0]!.ref
    return this.promoteSplitChildren(rootLevel + 1, split)
  }

  /** Insert a strictly key-sorted batch of entries with leaf-level coalescing. */
  async putSortedBatch(root: PhysicalRef, entries: readonly BTreeEntry[]): Promise<PhysicalRef> {
    if (entries.length === 0) return root
    if (entries.length === 1) return this.put(root, entries[0]!.key, entries[0]!.value)
    for (const entry of entries) {
      if (4 + entry.key.byteLength + entry.value.byteLength > NODE_BODY_LIMIT) {
        throw new VfsErrnoError(Errno.EINVAL, "B+tree entry exceeds single 4 KiB page limit")
      }
    }
    if (root.pbn === NULL_PBN) {
      const cloned = entries.map((e) => ({
        key: new Uint8Array(e.key),
        value: new Uint8Array(e.value),
      }))
      return this.bulkLoadSorted(cloned)
    }
    const rootNode = this.getCachedNode(root) ?? (await this.loadNodeFromStorage(root))
    const split = await this.insertBatchRecursive(root, entries, 0, entries.length, 0)
    if (split.length === 1) return split[0]!.ref
    return this.promoteSplitChildren(rootNode.level + 1, split)
  }

  async delete(root: PhysicalRef, key: Uint8Array): Promise<PhysicalRef> {
    if (root.pbn === NULL_PBN) return root
    const rootNode = this.getCachedNode(root) ?? (await this.loadNodeFromStorage(root))
    const res = await this.deleteRecursive(root, key, 0)
    if (!res.changed) return root
    if (res.children.length === 0) return NULL_PHYSICAL_REF
    if (res.children.length === 1) {
      return this.collapseSingleChildRoot(res.children[0]!.ref)
    }
    return this.promoteSplitChildren(rootNode.level + 1, res.children)
  }

  /** Delete all entries whose keys start with `prefix` in a single CoW pass (O(height) blocks). */
  async deletePrefix(root: PhysicalRef, prefix: Uint8Array): Promise<PhysicalRef> {
    if (root.pbn === NULL_PBN) return NULL_PHYSICAL_REF
    if (prefix.byteLength === 0) return NULL_PHYSICAL_REF
    const rootNode = this.getCachedNode(root) ?? (await this.loadNodeFromStorage(root))
    const res = await this.deletePrefixRecursive(root, prefix, 0)
    if (!res.changed) return root
    if (res.children.length === 0) return NULL_PHYSICAL_REF
    if (res.children.length === 1) {
      return this.collapseSingleChildRoot(res.children[0]!.ref)
    }
    return this.promoteSplitChildren(rootNode.level + 1, res.children)
  }

  private async deletePrefixRecursive(
    ref: PhysicalRef,
    prefix: Uint8Array,
    depth: number,
  ): Promise<{
    readonly changed: boolean
    readonly children: InternalChild[]
    readonly singleNode?: BTreeNode
  }> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree height limit exceeded")
    }
    const node = this.getCachedNode(ref) ?? (await this.loadNodeFromStorage(ref))
    if (node.kind === "leaf") {
      const kept = node.entries.filter((e) => !hasKeyPrefix(e.key, prefix))
      if (kept.length === node.entries.length) return { changed: false, children: [] }
      if (kept.length === 0) return { changed: true, children: [] }
      const leaf: LeafNode = { kind: "leaf", level: 0, entries: kept }
      const writtenRes = this.writeNode(leaf, ref.pbn)
      const written = writtenRes instanceof Promise ? await writtenRes : writtenRes
      return { changed: true, children: [{ key: kept[0]!.key, ref: written }], singleNode: leaf }
    }
    const scan = await this.scanPrefixDeleteChildren(node.children, prefix, depth)
    if (!scan.changed) return { changed: false, children: [] }
    if (scan.nextChildren.length === 0) return { changed: true, children: [] }
    let nextChildren = scan.nextChildren
    // First directly merge any newly adjacent boundary pairs across dropped whole subtrees!
    for (const leftPbn of scan.boundaryLeftPbns) {
      const leftIdx = nextChildren.findIndex((c) => c.ref.pbn === leftPbn)
      if (leftIdx < 0 || leftIdx + 1 >= nextChildren.length) continue
      const compacted = await this.tryMergePair(nextChildren, leftIdx, false)
      if (compacted) nextChildren = compacted
    }
    // Then compact any surviving underfull rewritten children against either sibling!
    for (const pbn of scan.candidatePbns) {
      const idx = nextChildren.findIndex((c) => c.ref.pbn === pbn)
      if (idx < 0) continue
      const candidateRef = nextChildren[idx]!.ref
      const loaded =
        this.getCachedNode(candidateRef) ?? (await this.loadNodeFromStorage(candidateRef))
      const compacted = await this.tryMergeWithSibling(nextChildren, idx, loaded)
      if (compacted) nextChildren = compacted
    }
    return this.packInternalAfterDelete(node.level, nextChildren, ref.pbn)
  }

  private async scanPrefixDeleteChildren(
    children: readonly InternalChild[],
    prefix: Uint8Array,
    depth: number,
  ): Promise<{
    readonly changed: boolean
    readonly nextChildren: InternalChild[]
    readonly candidatePbns: Set<bigint>
    readonly boundaryLeftPbns: Set<bigint>
  }> {
    let changed = false
    const nextChildren: InternalChild[] = []
    const candidatePbns = new Set<bigint>()
    const boundaryLeftPbns = new Set<bigint>()
    let droppedPrev = false

    const recordDroppedBoundary = (): void => {
      droppedPrev = true
      const leftNeighbor = nextChildren[nextChildren.length - 1]
      if (!leftNeighbor) return
      candidatePbns.add(leftNeighbor.ref.pbn)
      boundaryLeftPbns.add(leftNeighbor.ref.pbn)
    }

    for (let i = 0; i < children.length; i++) {
      const child = children[i]!
      const nextSep = i + 1 < children.length ? children[i + 1]!.key : undefined
      if (nextSep && compareBytes(nextSep, prefix) <= 0) {
        nextChildren.push(child)
        continue
      }
      if (compareBytes(child.key, prefix) > 0 && !hasKeyPrefix(child.key, prefix)) {
        if (droppedPrev) candidatePbns.add(child.ref.pbn)
        nextChildren.push(...children.slice(i))
        break
      }
      if (hasKeyPrefix(child.key, prefix) && nextSep && hasKeyPrefix(nextSep, prefix)) {
        changed = true
        recordDroppedBoundary()
        continue
      }
      const childRes = await this.deletePrefixRecursive(child.ref, prefix, depth + 1)
      if (!childRes.changed) {
        if (droppedPrev) candidatePbns.add(child.ref.pbn)
        droppedPrev = false
        nextChildren.push(child)
        continue
      }
      changed = true
      if (childRes.children.length === 0) {
        recordDroppedBoundary()
        continue
      }
      droppedPrev = false
      nextChildren.push(...childRes.children)
      if (childRes.children.length === 1) candidatePbns.add(childRes.children[0]!.ref.pbn)
    }
    return { changed, nextChildren, candidatePbns, boundaryLeftPbns }
  }

  private async collapseSingleChildRoot(ref: PhysicalRef): Promise<PhysicalRef> {
    let current = ref
    for (let depth = 0; depth < MAX_TREE_HEIGHT; depth++) {
      const loaded = this.getCachedNode(current) ?? (await this.loadNodeFromStorage(current))
      if (loaded.kind !== "internal" || loaded.children.length !== 1) return current
      current = loaded.children[0]!.ref
    }
    return current
  }

  private async promoteSplitChildren(
    startLevel: number,
    initial: InternalChild[],
  ): Promise<PhysicalRef> {
    let level = startLevel
    let cur = initial
    while (cur.length > 1) {
      if (level >= MAX_TREE_HEIGHT) {
        throw new VfsErrnoError(Errno.ENOSPC, "B+tree height limit exceeded")
      }
      cur = await this.packInternalChildren(level, cur)
      level++
    }
    return cur[0]!.ref
  }

  /** Collect every leaf entry in the tree in key order. */
  async scanAll(root: PhysicalRef): Promise<BTreeEntry[]> {
    const out: BTreeEntry[] = []
    let afterKey: Uint8Array | undefined
    while (true) {
      const batch = await this.scanPrefix(root, new Uint8Array(0), afterKey, 128)
      out.push(...batch)
      if (batch.length < 128) break
      afterKey = batch[batch.length - 1]!.key
    }
    return out
  }

  /** Collect every physical PBN referenced by the tree (used by Storage 1B tracing GC). */
  async traceNodePbns(root: PhysicalRef, visit: (ref: PhysicalRef) => void): Promise<void> {
    if (root.pbn === NULL_PBN) return
    await this.traceRecursive(root, visit, 0)
  }

  private async traceRecursive(
    ref: PhysicalRef,
    visit: (ref: PhysicalRef) => void,
    depth: number,
  ): Promise<void> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree height overflow during trace")
    }
    visit(ref)
    const node = this.getCachedNode(ref) ?? (await this.loadNodeFromStorage(ref))
    if (node.kind === "leaf") return
    for (const child of node.children) {
      await this.traceRecursive(child.ref, visit, depth + 1)
    }
  }

  private async scanPrefixInto(
    root: PhysicalRef,
    prefix: Uint8Array,
    afterKey: Uint8Array | undefined,
    limit: number,
    out: BTreeEntry[],
    copy: boolean,
  ): Promise<void> {
    if (root.pbn === NULL_PBN || limit <= 0) return
    const startKey = afterKey && compareBytes(afterKey, prefix) > 0 ? afterKey : prefix
    const stack: ScanFrame[] = []
    let curRef: PhysicalRef | undefined = root
    let useStartKey = true

    while (curRef !== undefined) {
      if (stack.length >= MAX_TREE_HEIGHT) {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree exceeded maximum height")
      }
      const node: BTreeNode = this.getCachedNode(curRef) ?? (await this.loadNodeFromStorage(curRef))
      if (node.kind === "internal") {
        const firstChild: number = useStartKey ? findChildIndex(node.children, startKey) : 0
        stack.push({ children: node.children, index: firstChild })
        curRef = node.children[firstChild]!.ref
        continue
      }
      const keepGoing = collectFromLeaf(
        node,
        prefix,
        startKey,
        afterKey,
        useStartKey,
        limit,
        out,
        copy,
      )
      if (!keepGoing) return
      useStartKey = false
      curRef = advanceScanStack(stack, prefix)
    }
  }

  private async insertBatchRecursive(
    ref: PhysicalRef,
    entries: readonly BTreeEntry[],
    start: number,
    end: number,
    depth: number,
  ): Promise<InternalChild[]> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree height overflow on batch insert")
    }
    const node = this.getCachedNode(ref) ?? (await this.loadNodeFromStorage(ref))
    if (node.kind === "leaf") {
      return this.insertBatchIntoLeaf(node, entries, start, end, ref.pbn)
    }
    const nextChildren: InternalChild[] = []
    let cursor = start
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i]!
      const nextSep = i + 1 < node.children.length ? node.children[i + 1]!.key : undefined
      if (cursor >= end || (nextSep && compareBytes(entries[cursor]!.key, nextSep) >= 0)) {
        nextChildren.push(child)
        continue
      }
      let sliceEnd = end
      if (nextSep) {
        sliceEnd = findFirstGreaterOrEqual(entries, cursor, end, nextSep)
      }
      const updated = await this.insertBatchRecursive(
        child.ref,
        entries,
        cursor,
        sliceEnd,
        depth + 1,
      )
      nextChildren.push(...updated)
      cursor = sliceEnd
    }
    return this.packInternalChildren(node.level, nextChildren, ref.pbn)
  }

  private async insertBatchIntoLeaf(
    node: LeafNode,
    entries: readonly BTreeEntry[],
    start: number,
    end: number,
    reusePbn: bigint,
  ): Promise<InternalChild[]> {
    const merged: BTreeEntry[] = []
    let a = 0
    let b = start
    const oldEntries = node.entries
    while (a < oldEntries.length && b < end) {
      const cmp = compareBytes(oldEntries[a]!.key, entries[b]!.key)
      if (cmp < 0) {
        merged.push(oldEntries[a++]!)
        continue
      }
      const incoming = entries[b++]!
      merged.push({ key: new Uint8Array(incoming.key), value: new Uint8Array(incoming.value) })
      if (cmp === 0) a++
    }
    while (a < oldEntries.length) merged.push(oldEntries[a++]!)
    while (b < end) {
      const incoming = entries[b++]!
      merged.push({ key: new Uint8Array(incoming.key), value: new Uint8Array(incoming.value) })
    }
    const groups = partitionByBytes(merged, leafEntrySize, NODE_BODY_LIMIT)
    return this.writeLeafGroups(groups, reusePbn)
  }

  private writeInsertedLeaf(
    node: LeafNode,
    key: Uint8Array,
    value: Uint8Array,
    reusePbn: bigint,
  ): InternalChild[] | Promise<InternalChild[]> {
    const nextEntries = node.entries.slice()
    const idx = binarySearchLeaf(nextEntries, key)
    const item: BTreeEntry = { key: new Uint8Array(key), value: new Uint8Array(value) }
    if (idx >= 0) nextEntries[idx] = item
    else nextEntries.splice(~idx, 0, item)
    const groups = partitionByBytes(nextEntries, leafEntrySize, NODE_BODY_LIMIT)
    return this.writeLeafGroups(groups, reusePbn)
  }

  private writeLeafGroups(
    groups: readonly (readonly BTreeEntry[])[],
    reusePbn: bigint,
  ): InternalChild[] | Promise<InternalChild[]> {
    if (groups.length === 1) {
      const entries = groups[0]!
      const written = this.writeNode({ kind: "leaf", level: 0, entries }, reusePbn)
      if (!(written instanceof Promise)) return [{ key: entries[0]!.key, ref: written }]
      return written.then((ref) => [{ key: entries[0]!.key, ref }])
    }
    return this.writeMultipleLeafGroups(groups, reusePbn)
  }

  private async writeMultipleLeafGroups(
    groups: readonly (readonly BTreeEntry[])[],
    reusePbn: bigint,
  ): Promise<InternalChild[]> {
    const out: InternalChild[] = []
    for (let i = 0; i < groups.length; i++) {
      const entries = groups[i]!
      const written = this.writeNode(
        { kind: "leaf", level: 0, entries },
        i === 0 ? reusePbn : undefined,
      )
      const ref = written instanceof Promise ? await written : written
      out.push({ key: entries[0]!.key, ref })
    }
    return out
  }

  private writeInternalGroups(
    level: number,
    groups: readonly (readonly InternalChild[])[],
    reusePbn?: bigint,
  ): InternalChild[] | Promise<InternalChild[]> {
    if (groups.length === 1) {
      const group = groups[0]!
      const written = this.writeNode({ kind: "internal", level, children: group }, reusePbn)
      if (!(written instanceof Promise)) return [{ key: group[0]!.key, ref: written }]
      return written.then((ref) => [{ key: group[0]!.key, ref }])
    }
    return this.writeMultipleInternalGroups(level, groups, reusePbn)
  }

  private async writeMultipleInternalGroups(
    level: number,
    groups: readonly (readonly InternalChild[])[],
    reusePbn?: bigint,
  ): Promise<InternalChild[]> {
    const out: InternalChild[] = []
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!
      const written = this.writeNode(
        { kind: "internal", level, children: group },
        i === 0 ? reusePbn : undefined,
      )
      const ref = written instanceof Promise ? await written : written
      out.push({ key: group[0]!.key, ref })
    }
    return out
  }

  private packInternalChildren(
    level: number,
    children: InternalChild[],
    reusePbn?: bigint,
  ): InternalChild[] | Promise<InternalChild[]> {
    const groups = partitionByBytes(children, internalChildSize, NODE_BODY_LIMIT)
    return this.writeInternalGroups(level, groups, reusePbn)
  }

  private async deleteRecursive(
    ref: PhysicalRef,
    key: Uint8Array,
    depth: number,
  ): Promise<{
    readonly changed: boolean
    readonly children: InternalChild[]
    readonly singleNode?: BTreeNode
  }> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "B+tree height overflow on delete")
    }
    const node = this.getCachedNode(ref) ?? (await this.loadNodeFromStorage(ref))
    if (node.kind === "leaf") {
      const idx = binarySearchLeaf(node.entries, key)
      if (idx < 0) return { changed: false, children: [] }
      const nextEntries = node.entries.slice()
      nextEntries.splice(idx, 1)
      if (nextEntries.length === 0) return { changed: true, children: [] }
      const leaf: LeafNode = { kind: "leaf", level: 0, entries: nextEntries }
      const writtenRes = this.writeNode(leaf, ref.pbn)
      const written = writtenRes instanceof Promise ? await writtenRes : writtenRes
      return {
        changed: true,
        children: [{ key: nextEntries[0]!.key, ref: written }],
        singleNode: leaf,
      }
    }
    const childIdx = findChildIndex(node.children, key)
    const childRes = await this.deleteRecursive(node.children[childIdx]!.ref, key, depth + 1)
    if (!childRes.changed) return { changed: false, children: [] }

    const nextChildren = node.children.slice()
    if (childRes.children.length === 0) {
      nextChildren.splice(childIdx, 1)
      if (nextChildren.length === 0) return { changed: true, children: [] }
    } else if (childRes.singleNode && childRes.children.length === 1) {
      nextChildren[childIdx] = childRes.children[0]!
      const compacted = await this.tryMergeWithSibling(nextChildren, childIdx, childRes.singleNode)
      if (compacted) {
        return this.packInternalAfterDelete(node.level, compacted, ref.pbn)
      }
    } else {
      nextChildren.splice(childIdx, 1, ...childRes.children)
    }
    return this.packInternalAfterDelete(node.level, nextChildren, ref.pbn)
  }

  private async packInternalAfterDelete(
    level: number,
    children: InternalChild[],
    reusePbn?: bigint,
  ): Promise<{
    readonly changed: true
    readonly children: InternalChild[]
    readonly singleNode?: BTreeNode
  }> {
    const packedRes = this.packInternalChildren(level, children, reusePbn)
    const packed = packedRes instanceof Promise ? await packedRes : packedRes
    if (packed.length === 1) {
      return {
        changed: true,
        children: packed,
        singleNode: { kind: "internal", level, children },
      }
    }
    return { changed: true, children: packed }
  }

  private async tryMergePair(
    children: InternalChild[],
    leftIdx: number,
    requireUnderflow: boolean,
  ): Promise<InternalChild[] | undefined> {
    if (leftIdx < 0 || leftIdx + 1 >= children.length) return undefined
    const leftRef = children[leftIdx]!.ref
    const rightRef = children[leftIdx + 1]!.ref
    const left = this.getCachedNode(leftRef) ?? (await this.loadNodeFromStorage(leftRef))
    const right = this.getCachedNode(rightRef) ?? (await this.loadNodeFromStorage(rightRef))
    if (left.kind !== right.kind || left.level !== right.level) return undefined
    const out = children.slice()
    if (left.kind === "leaf" && right.kind === "leaf") {
      if (
        requireUnderflow &&
        leafSize(left.entries) > NODE_BODY_LIMIT / 3 &&
        leafSize(right.entries) > NODE_BODY_LIMIT / 3
      ) {
        return undefined
      }
      const merged = left.entries.concat(right.entries)
      if (leafSize(merged) > NODE_BODY_LIMIT) return undefined
      const written = this.writeNode({ kind: "leaf", level: 0, entries: merged })
      const mergedRef = written instanceof Promise ? await written : written
      out.splice(leftIdx, 2, { key: merged[0]!.key, ref: mergedRef })
      return out
    }
    if (left.kind === "internal" && right.kind === "internal") {
      if (
        requireUnderflow &&
        internalSize(left.children) > NODE_BODY_LIMIT / 3 &&
        internalSize(right.children) > NODE_BODY_LIMIT / 3
      ) {
        return undefined
      }
      const merged = left.children.concat(right.children)
      if (internalSize(merged) > NODE_BODY_LIMIT) return undefined
      const written = this.writeNode({
        kind: "internal",
        level: left.level,
        children: merged,
      })
      const mergedRef = written instanceof Promise ? await written : written
      out.splice(leftIdx, 2, { key: merged[0]!.key, ref: mergedRef })
      return out
    }
    return undefined
  }

  private async tryMergeWithSibling(
    children: InternalChild[],
    childIdx: number,
    updatedChild: BTreeNode,
  ): Promise<InternalChild[] | undefined> {
    if (children.length < 2) return undefined
    const isUnderflow =
      updatedChild.kind === "leaf"
        ? leafSize(updatedChild.entries) <= NODE_BODY_LIMIT / 3
        : internalSize(updatedChild.children) <= NODE_BODY_LIMIT / 3
    if (!isUnderflow) return undefined
    if (childIdx > 0) {
      const mergedLeft = await this.tryMergePair(children, childIdx - 1, false)
      if (mergedLeft) return mergedLeft
    }
    if (childIdx + 1 < children.length) {
      return this.tryMergePair(children, childIdx, false)
    }
    return undefined
  }

  private getCachedNode(ref: PhysicalRef): BTreeNode | undefined {
    const cached = this.cache.get(ref.pbn)
    if (cached) {
      if (cached.incarnation === ref.incarnation && cached.crc === ref.crc >>> 0) {
        this.keepCached(ref.pbn, cached)
        return cached.node
      }
      this.cache.delete(ref.pbn)
    }
    const borrowed = this.borrowFrom?.peekCachedNode(ref)
    if (!borrowed) return undefined
    this.cacheNode(ref, borrowed)
    return borrowed
  }

  /**
   * Make a hit entry the newest, unless it is still among the newest quarter: every walk hits the
   * same few upper nodes, and moving them each time costs more than the lookup. A hit entry still
   * outlives newer nodes worth almost three quarters of the limit.
   */
  private keepCached(pbn: bigint, cached: CachedBTreeNode): void {
    if (this.cacheClock - cached.movedAt < this.maxCachedPages >> 2) return
    this.cache.delete(pbn)
    cached.movedAt = ++this.cacheClock
    this.cache.set(pbn, cached)
  }

  private async loadNodeFromStorage(ref: PhysicalRef): Promise<BTreeNode> {
    const page = await this.storage.readNode(ref)
    const decoded = decodeBTreePage(page, ref, this.validateKey)
    this.cacheNode(ref, decoded)
    return decoded
  }

  private readNodesDirect(refs: readonly PhysicalRef[]): Promise<readonly Uint8Array[]> {
    return (
      this.storage.readNodesDirect?.(refs) ??
      Promise.all(refs.map((ref) => this.storage.readNode(ref)))
    )
  }

  private writeNode(node: BTreeNode, reusePbn?: bigint): PhysicalRef | Promise<PhysicalRef> {
    const incarnation = this.storage.nextIncarnation()
    const { page, crc } = encodeBTreePageWithCrc(node, incarnation)
    if (
      reusePbn !== undefined &&
      this.storage.canUpdateNodeInPlace?.(reusePbn) &&
      this.storage.updateNodeInPlace
    ) {
      const ref = this.storage.updateNodeInPlace(reusePbn, page, incarnation, crc)
      this.cacheNode(ref, node)
      return ref
    }
    const allocated = this.storage.allocateAndWriteNode(page, incarnation, crc)
    if (!(allocated instanceof Promise)) {
      this.cacheNode(allocated, node)
      return allocated
    }
    return allocated.then((ref) => {
      this.cacheNode(ref, node)
      return ref
    })
  }

  /**
   * Build a balanced CoW B+tree bottom-up from strictly key-sorted entries.
   * Uses the exact same greedy byte-packing as `computeBulkLoadPageCount(entries)`,
   * guaranteeing the exact number of `writeNode()` allocations!
   */
  async bulkLoadSorted(entries: readonly BTreeEntry[]): Promise<PhysicalRef> {
    if (entries.length === 0) return NULL_PHYSICAL_REF
    const leafGroups = packGreedyByBytes(entries, leafEntrySize, NODE_BODY_LIMIT)
    let children: InternalChild[] = []
    for (const group of leafGroups) {
      const written = this.writeNode({ kind: "leaf", level: 0, entries: group })
      const ref = written instanceof Promise ? await written : written
      children.push({ key: group[0]!.key, ref })
    }
    let level = 1
    while (children.length > 1) {
      if (level >= MAX_TREE_HEIGHT) {
        throw new VfsErrnoError(Errno.ENOSPC, "B+tree height limit exceeded during bulk load")
      }
      const groups = packGreedyByBytes(children, internalChildSize, NODE_BODY_LIMIT)
      const nextChildren: InternalChild[] = []
      for (const group of groups) {
        const written = this.writeNode({ kind: "internal", level, children: group })
        const ref = written instanceof Promise ? await written : written
        nextChildren.push({ key: group[0]!.key, ref })
      }
      children = nextChildren
      level++
    }
    return children[0]!.ref
  }

  /**
   * Bounded iterative traversal visiting every live metadata node (and leaf entries) in a B+tree
   * for §7.4 tracing GC. Validates every node's CRC-32 and incarnation. When `bypassCache: true`,
   * reads every node directly from disk so fallback corruption cannot be hidden by RAM caches,
   * and reads siblings together (`NodeReadAhead`).
   */
  async visitAllNodes(
    root: PhysicalRef,
    onNode: (ref: PhysicalRef, leafEntries?: readonly CachedBTreeEntry[]) => Promise<void> | void,
    options?: TreeWalkOptions,
  ): Promise<number> {
    if (root.pbn === NULL_PBN) return 0
    const enter = options?.enter
    const visitedNodes = options?.visitedNodes
    const direct = options?.bypassCache
      ? new NodeReadAhead((refs) => this.readNodesDirect(refs), visitedNodes)
      : undefined
    let visited = 0
    const stack: QueuedNode[] = [{ ref: root, depth: 0 }]
    while (stack.length > 0) {
      const top = stack.pop()!
      if (visitedNodes?.has(top.ref.pbn) || enter?.(top.ref) === false) {
        direct?.forget(top.ref.pbn)
        continue
      }
      if (top.depth >= MAX_TREE_HEIGHT) {
        throw new CorruptDiskError(
          VfsErrorCode.CorruptDisk,
          "B+tree height limit exceeded during trace",
        )
      }
      const node = direct
        ? decodeBTreePage(await direct.take(top, stack), top.ref, this.validateKey)
        : (this.getCachedNode(top.ref) ?? (await this.loadNodeFromStorage(top.ref)))
      visitedNodes?.add(top.ref.pbn)
      visited++
      if (node.kind === "leaf") {
        await onNode(top.ref, node.entries)
        continue
      }
      await onNode(top.ref, undefined)
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ ref: node.children[i]!.ref, depth: top.depth + 1 })
      }
    }
    return visited
  }

  /**
   * Give every node that `moves` a new place, and rewrite the nodes above it. Subtrees in which
   * nothing changes stay as they are.
   */
  async rewriteNodes(root: PhysicalRef, rewrite: NodeRewrite): Promise<PhysicalRef> {
    if (root.pbn === NULL_PBN) return root
    return this.rewriteRecursive(root, rewrite, 0)
  }

  private async rewriteRecursive(
    ref: PhysicalRef,
    rewrite: NodeRewrite,
    depth: number,
  ): Promise<PhysicalRef> {
    if (depth >= MAX_TREE_HEIGHT) {
      throw new CorruptDiskError(
        VfsErrorCode.CorruptDisk,
        "B+tree height limit exceeded during rewrite",
      )
    }
    if (!rewrite.enter(ref.pbn)) return ref
    const node = this.getCachedNode(ref) ?? (await this.loadNodeFromStorage(ref))
    const reusePbn = rewrite.moves(ref.pbn) ? undefined : ref.pbn
    if (node.kind === "leaf") {
      const entries = await rewrite.updateLeaf?.(node.entries)
      if (reusePbn !== undefined && !entries) return ref
      return this.writeNode(entries ? { ...node, entries } : node, reusePbn)
    }
    let changed = reusePbn === undefined
    const children: InternalChild[] = []
    for (const child of node.children) {
      const next = await this.rewriteRecursive(child.ref, rewrite, depth + 1)
      if (next !== child.ref) changed = true
      children.push({ key: child.key, ref: next })
    }
    if (!changed) return ref
    return this.writeNode({ kind: "internal", level: node.level, children }, reusePbn)
  }

  private cacheNode(ref: PhysicalRef, node: BTreeNode): void {
    if (this.maxCachedPages <= 0) return
    if (this.cache.has(ref.pbn)) {
      this.cache.delete(ref.pbn)
    } else if (this.cache.size >= this.maxCachedPages) {
      evictOldest(this.cache, this.maxCachedPages)
    }
    this.cache.set(ref.pbn, {
      incarnation: ref.incarnation,
      crc: ref.crc >>> 0,
      node,
      movedAt: ++this.cacheClock,
    })
  }
}

function collectFromLeaf(
  node: LeafNode,
  prefix: Uint8Array,
  startKey: Uint8Array,
  afterKey: Uint8Array | undefined,
  useStartKey: boolean,
  limit: number,
  out: BTreeEntry[],
  copy: boolean,
): boolean {
  let startIdx = 0
  if (useStartKey) {
    const rawIdx = binarySearchLeaf(node.entries, startKey)
    startIdx = rawIdx >= 0 ? rawIdx : ~rawIdx
  }
  for (let i = startIdx; i < node.entries.length; i++) {
    const entry = node.entries[i]!
    if (useStartKey && afterKey && compareBytes(entry.key, afterKey) <= 0) continue
    if (prefix.byteLength > 0 && !hasKeyPrefix(entry.key, prefix)) {
      return false
    }
    out.push(
      copy
        ? { key: new Uint8Array(entry.key), value: new Uint8Array(entry.value) }
        : { key: entry.key, value: entry.value },
    )
    if (out.length >= limit) return false
  }
  return true
}

function advanceScanStack(stack: ScanFrame[], prefix: Uint8Array): PhysicalRef | undefined {
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    top.index++
    if (top.index >= top.children.length) {
      stack.pop()
      continue
    }
    const child = top.children[top.index]!
    if (
      prefix.byteLength > 0 &&
      !hasKeyPrefix(child.key, prefix) &&
      compareBytes(child.key, prefix) > 0
    ) {
      return undefined
    }
    return child.ref
  }
  return undefined
}

function findFirstGreaterOrEqual(
  entries: readonly BTreeEntry[],
  start: number,
  end: number,
  target: Uint8Array,
): number {
  let lo = start
  let hi = end
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (compareBytes(entries[mid]!.key, target) < 0) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * Partition variable-size B+tree items into 1..k byte-fit chunks where EVERY chunk strictly
 * satisfies `chunkBytes <= limit` (never overflowing a 4 KiB page on skewed sizes like 1000+3500+100).
 */
function partitionByBytes<T>(
  items: readonly T[],
  itemBytes: (item: T) => number,
  limit: number,
): T[][] {
  let total = 0
  for (const item of items) {
    const sz = itemBytes(item)
    if (sz > limit) throw new VfsErrnoError(Errno.EINVAL, "Single B+tree item exceeds page limit")
    total += sz
  }
  if (total <= limit) return [items.slice()]
  const target = Math.min(limit, Math.ceil(total / 2))
  const groups: T[][] = []
  let current: T[] = []
  let curBytes = 0
  for (const item of items) {
    const sz = itemBytes(item)
    if (current.length > 0 && curBytes + sz > limit) {
      groups.push(current)
      current = [item]
      curBytes = sz
      continue
    }
    current.push(item)
    curBytes += sz
    if (groups.length === 0 && curBytes >= target) {
      groups.push(current)
      current = []
      curBytes = 0
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

function leafEntrySize(entry: BTreeEntry): number {
  return 4 + entry.key.byteLength + entry.value.byteLength
}

function internalChildSize(child: { readonly key: Uint8Array }): number {
  return 2 + child.key.byteLength + REF_ENCODED_BYTES
}

function packGreedyByBytes<T>(
  items: readonly T[],
  itemBytes: (item: T) => number,
  limit: number,
): T[][] {
  const groups: T[][] = []
  let current: T[] = []
  let curBytes = 0
  for (const item of items) {
    const sz = itemBytes(item)
    if (sz > limit) throw new VfsErrnoError(Errno.EINVAL, "Single B+tree item exceeds page limit")
    if (current.length > 0 && curBytes + sz > limit) {
      groups.push(current)
      current = [item]
      curBytes = sz
      continue
    }
    current.push(item)
    curBytes += sz
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/** Exact deterministic page count written by `CowBTree.bulkLoadSorted(entries)`. */
export function computeBulkLoadPageCount(entries: readonly BTreeEntry[]): number {
  if (entries.length === 0) return 0
  const leafGroups = packGreedyByBytes(entries, leafEntrySize, NODE_BODY_LIMIT)
  let totalPages = leafGroups.length
  let keys = leafGroups.map((g) => ({ key: g[0]!.key }))
  let level = 1
  while (keys.length > 1) {
    if (level >= MAX_TREE_HEIGHT) {
      throw new VfsErrnoError(Errno.ENOSPC, "B+tree height limit exceeded during bulk sizing")
    }
    const groups = packGreedyByBytes(keys, internalChildSize, NODE_BODY_LIMIT)
    totalPages += groups.length
    keys = groups.map((g) => ({ key: g[0]!.key }))
    level++
  }
  return totalPages
}
