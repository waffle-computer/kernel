import { bytesEqual, validateEntryName } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { assertUnsealedDirectory } from "../permissions.js"
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
} from "../types.js"
import type { BTreeEntry, CowBTree } from "./btree.js"
import {
  INLINE_DATA_MAX_BYTES,
  decodeDirEntry,
  decodeInode,
  decodeOrphan,
  decodeReceipt,
  decodeStage,
  encodeFileBlock,
  encodeReceipt,
  encodeStage,
  type DiskInode,
  type ReceiptRecord,
} from "./codec.js"
import { Sha256Hasher } from "./crc32.js"
import type { PhysicalRef } from "./format.js"
import {
  KeyTag,
  decodeU64Key,
  encodeBytesKey,
  encodeDirEntryKey,
  encodeFileBlockKey,
  encodeU64Key,
} from "./keys.js"
import type { DiskDirEntryOps } from "./read-helpers.js"
import type { DiskfsRoots } from "./root-record.js"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../shared/staged-publish.js"
import { NodeKinds } from "../../core/node-kinds.js"

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)
const utf8Encoder = new TextEncoder()

export interface FileStageHandle {
  readonly stageId: bigint
  readonly inode: InodeId
  readonly mode: number
  readonly uid: number
  readonly gid: number
  size: bigint
  readonly tail: Uint8Array
  tailUsed: number
  closed: boolean
  /** True when uncommitted stage creation or appends have not yet been durably committed. */
  dirtySinceCommit: boolean
  dirtyBlocksSinceFlush: number
  /** Chunk-boundary-independent streaming SHA-256 content hasher. */
  contentHash: Sha256Hasher
}

export interface StageCommitOptions {
  readonly exclusive?: boolean
  readonly expectEntry?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly preconditionsVerified?: boolean
  readonly sealed?: boolean
  readonly opId?: string
  readonly fingerprint?: Uint8Array
  readonly linkChainTag?: string
}

export interface CompleteFileCommitOptions extends StageCommitOptions {
  readonly mode?: number
  readonly uid?: number
  readonly gid?: number
}

export interface DiskfsStageHost extends DiskDirEntryOps {
  readonly btree: CowBTree
  readonly roots: DiskfsRoots
  readonly committedReceiptsRoot: PhysicalRef
  readonly activeStages: Map<bigint, FileStageHandle>
  readonly ownerEpoch: bigint
  readonly readOnlyDriver: boolean
  readonly released: boolean
  nextCommitSequence(): bigint
  allocIno(): bigint
  allocIncarnation(): bigint
  nextContentVersion(current?: bigint): bigint
  nextMetadataVersion(current?: bigint): bigint
  nextMutationSeq(): bigint
  markDirty(): void
  onStageCreated(): void
  onStageRemoved(): void
  onOrphanRemoved(): void
  requireInode(ino: InodeId): Promise<DiskInode>
  requireDirectory(ino: InodeId): Promise<DiskInode>
  putInode(node: DiskInode): Promise<void>
  /** Claim an unpinned inode for reclamation; `tryRetainOpen` fails on it while claimed. */
  beginReclaiming(ino: InodeId): boolean
  endReclaiming(ino: InodeId): void
  deleteInodeAndBlocks(ino: InodeId): Promise<void>
  allocateDataBlock(bytes: Uint8Array): Promise<PhysicalRef>
  flushPendingBlocksToDiskOnly(): Promise<void>
  assertFullEntryVersion(
    parentIno: InodeId,
    existingRaw: Uint8Array | undefined,
    expected: EntryVersion,
  ): Promise<void>
  formatEntryVersion(parent: InodeId, seq: bigint): string
  toRecord(node: DiskInode): InodeRecord
}

function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n
}

export function encodeOpIdKey(opId: string): Uint8Array {
  return encodeBytesKey(KeyTag.RECEIPT, utf8Encoder.encode(opId))
}

function hashU32(h: Sha256Hasher, v: number): void {
  const b = new Uint8Array(4)
  new DataView(b.buffer).setUint32(0, v >>> 0, true)
  h.update(b)
}

function hashU64(h: Sha256Hasher, v: bigint): void {
  const b = new Uint8Array(8)
  new DataView(b.buffer).setBigUint64(0, v, true)
  h.update(b)
}

function hashLengthPrefixedBytes(h: Sha256Hasher, bytes: Uint8Array): void {
  hashU32(h, bytes.byteLength)
  h.update(bytes)
}

function hashLengthPrefixedString(h: Sha256Hasher, value: string): void {
  hashLengthPrefixedBytes(h, utf8Encoder.encode(value))
}

export function hashBytesSha256(bytes: Uint8Array): Uint8Array {
  const h = new Sha256Hasher()
  if (bytes.byteLength > 0) h.update(bytes)
  return h.digest()
}

interface FileBindingMeta {
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly size: bigint
  readonly contentDigest: Uint8Array
}

const OptionalBoolTag = Object.freeze({
  OMITTED: 0,
  FALSE: 1,
  TRUE: 2,
} as const)

function encodeOptionalBool(value: boolean | undefined): number {
  if (value === undefined) return OptionalBoolTag.OMITTED
  return value ? OptionalBoolTag.TRUE : OptionalBoolTag.FALSE
}

/** Ends the binding of a sealed file. An unsealed file's binding has nothing in its place. */
const SEALED_MARK = Uint8Array.of(1)

function computeFileBindingDigest(
  meta: FileBindingMeta,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
): Uint8Array {
  const h = new Sha256Hasher()
  hashU64(h, parentIno)
  hashLengthPrefixedBytes(h, name)
  hashU32(h, meta.mode)
  hashU32(h, meta.uid)
  hashU32(h, meta.gid)
  h.update(
    new Uint8Array([
      options.exclusive ? 1 : 0,
      options.expectEntry ? 1 : 0,
      options.ifSize !== undefined ? 1 : 0,
      encodeOptionalBool(options.ifSingleLink),
    ]),
  )
  if (options.expectEntry) {
    hashLengthPrefixedString(h, options.expectEntry.file)
    hashLengthPrefixedString(h, options.expectEntry.entry)
    hashLengthPrefixedString(h, options.expectEntry.content)
    hashLengthPrefixedString(h, options.expectEntry.metadata)
  }
  if (options.ifSize !== undefined) {
    hashU64(h, options.ifSize)
  }
  if (options.linkChainTag) {
    hashLengthPrefixedString(h, options.linkChainTag)
  }
  hashU64(h, meta.size)
  h.update(meta.contentDigest)
  if (options.sealed) h.update(SEALED_MARK)
  return h.digest()
}

/**
 * Compute an unambiguous 32-byte SHA-256 binding digest over length-prefixed canonical fields:
 * destination (parentIno, name), creation metadata (mode, uid, gid), preconditions (exclusive,
 * expectEntry, ifSize, ifSingleLink), staged byte length, streaming SHA-256 content digest, and
 * whether the file is sealed.
 */
export function computeStageBindingDigest(
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
): Uint8Array {
  return computeFileBindingDigest(
    {
      mode: stage.mode,
      uid: stage.uid,
      gid: stage.gid,
      size: stage.size,
      contentDigest: stage.contentHash.digest(),
    },
    parentIno,
    name,
    options,
  )
}

export async function createFileStage(
  host: DiskfsStageHost,
  options: { readonly mode?: number; readonly uid?: number; readonly gid?: number },
): Promise<FileStageHandle> {
  // Reserve the new stage's recovery slot BEFORE allocating blocks so headroom is strictly enforced!
  host.onStageCreated()
  const ino = host.allocIno()
  const stageId = host.allocIncarnation()
  const now = nowNs()
  const node: DiskInode = {
    ino,
    generation: host.allocIncarnation(),
    kind: NodeKinds.FILE,
    mode: (options.mode ?? 0o644) & 0o7777,
    uid: options.uid ?? 0,
    gid: options.gid ?? 0,
    nlink: 0n,
    size: 0n,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
    dirRevision: 1n,
    inodeSealed: false,
    treeSealed: false,
  }
  await host.putInode(node)
  host.roots.stages = await host.btree.put(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stageId),
    encodeStage({ stageId, ino, ownerEpoch: host.ownerEpoch, size: 0n }),
  )
  host.markDirty()
  const handle: FileStageHandle = {
    stageId,
    inode: ino,
    mode: node.mode,
    uid: node.uid,
    gid: node.gid,
    size: 0n,
    tail: new Uint8Array(BLOCK_SIZE),
    tailUsed: 0,
    closed: false,
    dirtySinceCommit: true,
    dirtyBlocksSinceFlush: 0,
    contentHash: new Sha256Hasher(),
  }
  host.activeStages.set(stageId, handle)
  return handle
}

async function appendToFileStage(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  chunk: Uint8Array,
): Promise<void> {
  if (stage.closed || !host.activeStages.has(stage.stageId)) {
    throw new VfsErrnoError(Errno.EBADF, "FileStage is closed")
  }
  const end = stage.size + BigInt(chunk.byteLength)
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size")
  const pages: BTreeEntry[] = []
  let srcOff = 0
  while (srcOff < chunk.byteLength) {
    const space = BLOCK_SIZE - stage.tailUsed
    const take = Math.min(space, chunk.byteLength - srcOff)
    const slice = chunk.subarray(srcOff, srcOff + take)
    stage.tail.set(slice, stage.tailUsed)
    stage.contentHash.update(slice)
    stage.tailUsed += take
    srcOff += take
    stage.size += BigInt(take)
    if (stage.tailUsed !== BLOCK_SIZE) continue
    const pageIdx = (stage.size - BLOCK_SIZE_BIG) / BLOCK_SIZE_BIG
    const ref = await host.allocateDataBlock(new Uint8Array(stage.tail))
    pages.push({ key: encodeFileBlockKey(stage.inode, pageIdx), value: encodeFileBlock({ ref }) })
    stage.tailUsed = 0
    stage.dirtyBlocksSinceFlush++
    if (stage.dirtyBlocksSinceFlush < STAGE_FLUSH_THRESHOLD_BLOCKS) continue
    await putStagePages(host, stage.inode, pages)
    pages.length = 0
    await host.flushPendingBlocksToDiskOnly()
    stage.dirtyBlocksSinceFlush = 0
  }
  await putStagePages(host, stage.inode, pages)
  if (chunk.byteLength > 0) stage.dirtySinceCommit = true
}

/** Append to a FileStage, restoring its in-memory tail, size, and hash if the append fails. */
export async function appendToFileStageAtomically(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  chunk: Uint8Array,
): Promise<void> {
  const savedSize = stage.size
  const savedTailUsed = stage.tailUsed
  const savedTail = stage.tail.slice(0, savedTailUsed)
  const savedDirtyBlocks = stage.dirtyBlocksSinceFlush
  const savedContentHash = stage.contentHash.clone()
  try {
    await appendToFileStage(host, stage, chunk)
  } catch (err) {
    stage.size = savedSize
    stage.tailUsed = savedTailUsed
    stage.tail.set(savedTail, 0)
    stage.dirtyBlocksSinceFlush = savedDirtyBlocks
    stage.contentHash = savedContentHash
    throw err
  }
}

/** Record file-block references and inode accounting before the stage spills to disk. */
async function putStagePages(
  host: DiskfsStageHost,
  ino: InodeId,
  pages: readonly BTreeEntry[],
): Promise<void> {
  if (pages.length === 0) return
  host.roots.fileBlocks = await host.btree.putSortedBatch(host.roots.fileBlocks, pages)
  const node = await host.requireInode(ino)
  node.blocks += BigInt(pages.length * (BLOCK_SIZE / 512))
  await host.putInode(node)
  host.markDirty()
}

/** Write full and trailing 4 KiB pages for complete-file bytes directly onto `ino`. */
export async function writeCompleteFileBlocks(
  host: DiskfsStageHost,
  ino: InodeId,
  bytes: Uint8Array,
): Promise<bigint> {
  const pages: BTreeEntry[] = []
  const total = bytes.byteLength
  let pageIdx = 0n
  for (let off = 0; off < total; off += BLOCK_SIZE) {
    const end = Math.min(off + BLOCK_SIZE, total)
    const block = new Uint8Array(BLOCK_SIZE)
    block.set(bytes.subarray(off, end), 0)
    const ref = await host.allocateDataBlock(block)
    pages.push({ key: encodeFileBlockKey(ino, pageIdx), value: encodeFileBlock({ ref }) })
    pageIdx++
  }
  if (pages.length > 0) {
    host.roots.fileBlocks = await host.btree.putSortedBatch(host.roots.fileBlocks, pages)
  }
  return BigInt(pages.length * (BLOCK_SIZE / 512))
}

const NO_FINGERPRINT = new Uint8Array(0)

interface ReplayedOperation {
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly entryVersion: EntryVersion
  readonly replayed: true
  /** False while the first change is unsaved: a durable repeat still has to commit it. */
  readonly replayedDurable: boolean
  readonly replayedCommit: bigint
}

/**
 * Answer a repeated operation from the receipt its first request left, saved or not, without
 * touching live inodes: the file may have changed since. The caller fingerprint and the binding
 * digest (destination, preconditions, content) must both match. Undefined for a new operation.
 */
export async function replayOperation(
  host: DiskfsStageHost,
  opId: string | undefined,
  binding: Uint8Array | undefined,
  fingerprint: Uint8Array = NO_FINGERPRINT,
): Promise<ReplayedOperation | undefined> {
  if (opId === undefined || binding === undefined) return undefined
  const key = encodeOpIdKey(opId)
  const raw = await host.btree.get(host.roots.receipts, key)
  if (!raw) return undefined
  const rec = decodeReceipt(raw)
  if (!bytesEqual(rec.fingerprint, fingerprint) || !bytesEqual(rec.bindingDigest, binding)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId arguments or content mismatch")
  }
  const saved = await host.btree.get(host.committedReceiptsRoot, key)
  return {
    mutationSeq: rec.mutationSeq,
    targetIno: rec.targetIno,
    entryVersion: rec.entryVersion,
    replayed: true,
    replayedDurable: saved !== undefined,
    replayedCommit: rec.commitSequence,
  }
}

/** Apply or replay a staged file in the same savepoint as its optional freeze. */
export async function applyDiskFileStage(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
) {
  const contentDigest = stage.contentHash.digest()
  const binding =
    options.opId !== undefined
      ? computeFileBindingDigest(
          {
            mode: stage.mode,
            uid: stage.uid,
            gid: stage.gid,
            size: stage.size,
            contentDigest,
          },
          parentIno,
          name,
          options,
        )
      : undefined
  const replayed = await replayOperation(host, options.opId, binding, options.fingerprint)
  if (replayed) {
    await deleteStageRecord(host, stage)
    return replayed
  }
  host.markDirty()
  const { parent, existingRaw } = await validateFileCommitDestination(
    host,
    parentIno,
    name,
    options,
  )
  const node = await materializeStageInode(host, stage, contentDigest, Boolean(options.sealed))
  return finalizeCommittedFileNode(
    host,
    parent,
    parentIno,
    name,
    existingRaw,
    node,
    options,
    binding,
    stage.stageId,
  )
}

/** Apply or replay a complete-file publication in one savepoint without stage records. */
export async function applyDiskCompleteFile(
  host: DiskfsStageHost,
  bytes: Uint8Array,
  parentIno: InodeId,
  name: Uint8Array,
  options: CompleteFileCommitOptions,
) {
  const size = BigInt(bytes.byteLength)
  if (size > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size")
  const mode = (options.mode ?? 0o644) & 0o7777
  const uid = options.uid ?? 0
  const gid = options.gid ?? 0
  const contentDigest = hashBytesSha256(bytes)
  const binding =
    options.opId !== undefined
      ? computeFileBindingDigest({ mode, uid, gid, size, contentDigest }, parentIno, name, options)
      : undefined
  const replayed = await replayOperation(host, options.opId, binding, options.fingerprint)
  if (replayed) return replayed
  const { parent, existingRaw } = await validateFileCommitDestination(
    host,
    parentIno,
    name,
    options,
  )
  const now = nowNs()
  const ino = host.allocIno()
  const node: DiskInode = {
    ino,
    generation: host.allocIncarnation(),
    kind: NodeKinds.FILE,
    mode,
    uid,
    gid,
    nlink: 1n,
    size,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
    dirRevision: 1n,
    inodeSealed: Boolean(options.sealed),
    treeSealed: false,
    verifiedDigest: new Uint8Array(contentDigest),
  }
  if (bytes.byteLength <= INLINE_DATA_MAX_BYTES) {
    node.inlineData = new Uint8Array(bytes)
  } else {
    node.blocks = await writeCompleteFileBlocks(host, ino, bytes)
  }
  host.markDirty()
  return finalizeCommittedFileNode(
    host,
    parent,
    parentIno,
    name,
    existingRaw,
    node,
    options,
    binding,
  )
}

async function validateFileCommitDestination(
  host: DiskfsStageHost,
  parentIno: InodeId,
  name: Uint8Array,
  options: StageCommitOptions,
): Promise<{ readonly parent: DiskInode; readonly existingRaw: Uint8Array | undefined }> {
  validateEntryName(name)
  const parent = await host.requireDirectory(parentIno)
  assertUnsealedDirectory(host.toRecord(parent))
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  )
  if (!options.preconditionsVerified) {
    if (options.exclusive && existingRaw) {
      throw new VfsErrnoError(Errno.EEXIST, "Destination already exists")
    }
    if (options.expectEntry) {
      await host.assertFullEntryVersion(parentIno, existingRaw, options.expectEntry)
    }
  }
  if (existingRaw && decodeDirEntry(existingRaw).kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with staged file")
  }
  if (!options.preconditionsVerified && (options.ifSize !== undefined || options.ifSingleLink)) {
    const existingNode = existingRaw
      ? await host.requireInode(decodeDirEntry(existingRaw).targetIno)
      : undefined
    if (options.ifSize !== undefined && (!existingNode || existingNode.size !== options.ifSize)) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target file size mismatch (ifSize)")
    }
    if (options.ifSingleLink && existingNode && existingNode.nlink > 1n) {
      throw new VfsErrnoError(Errno.EAGAIN, "Target has multiple hardlinks (ifSingleLink)")
    }
  }
  return { parent, existingRaw }
}

async function materializeStageInode(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  contentDigest: Uint8Array,
  sealed: boolean,
): Promise<DiskInode> {
  const node = await host.requireInode(stage.inode)
  // Do NOT clear stage.tailUsed until after commitFileStage succeeds so rollback keeps tail intact!
  if (stage.tailUsed > 0) {
    if (stage.size <= BigInt(INLINE_DATA_MAX_BYTES)) {
      node.inlineData = stage.tail.slice(0, stage.tailUsed)
    } else {
      const pageIdx = (stage.size - BigInt(stage.tailUsed)) / BLOCK_SIZE_BIG
      const block = new Uint8Array(BLOCK_SIZE)
      block.set(stage.tail.subarray(0, stage.tailUsed), 0)
      const ref = await host.allocateDataBlock(block)
      host.roots.fileBlocks = await host.btree.put(
        host.roots.fileBlocks,
        encodeFileBlockKey(stage.inode, pageIdx),
        encodeFileBlock({ ref }),
      )
      node.blocks += BigInt(BLOCK_SIZE / 512)
    }
  } else if (stage.size === 0n) {
    node.inlineData = new Uint8Array(0)
  }

  node.size = stage.size
  node.nlink = 1n
  if (sealed) node.inodeSealed = true
  const now = nowNs()
  node.mtimeNs = now
  node.ctimeNs = now
  node.contentVersion = host.nextContentVersion(node.contentVersion)
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion)
  node.verifiedDigest = contentDigest
  return node
}

async function finalizeCommittedFileNode(
  host: DiskfsStageHost,
  parent: DiskInode,
  parentIno: InodeId,
  name: Uint8Array,
  existingRaw: Uint8Array | undefined,
  node: DiskInode,
  options: StageCommitOptions,
  binding: Uint8Array | undefined,
  stageId?: bigint,
) {
  await host.putInode(node)
  const entrySeq = existingRaw
    ? (await host.replaceEntry(parent, name, decodeDirEntry(existingRaw).targetIno, node)).entrySeq
    : await host.attachEntry(parent, name, node)
  if (stageId !== undefined) {
    host.roots.stages = await host.btree.delete(
      host.roots.stages,
      encodeU64Key(KeyTag.STAGE, stageId),
    )
    host.onStageRemoved()
  }
  const mutSeq = host.nextMutationSeq()
  const record = host.toRecord(node)
  const bareEntry = host.formatEntryVersion(parentIno, entrySeq)
  const entryVersion: EntryVersion = {
    file: record.fileIdentity,
    entry: options.linkChainTag ? `${bareEntry}${options.linkChainTag}` : bareEntry,
    content: record.contentVersion,
    metadata: record.metadataVersion,
  }

  if (options.opId !== undefined && binding !== undefined) {
    await recordStageReceipt(
      host,
      options.opId,
      options.fingerprint ?? new Uint8Array(0),
      binding,
      node.ino,
      mutSeq,
      entryVersion,
    )
  }
  return {
    targetIno: record.ino,
    inode: record,
    entryVersion,
    mutationSeq: mutSeq,
    replayed: false,
  }
}

/** Delete what the volume records of a stage. Its handle stays open, in case the commit fails. */
export async function deleteStageRecord(
  host: DiskfsStageHost,
  stage: FileStageHandle,
): Promise<void> {
  await host.deleteInodeAndBlocks(stage.inode)
  host.roots.stages = await host.btree.delete(
    host.roots.stages,
    encodeU64Key(KeyTag.STAGE, stage.stageId),
  )
  host.onStageRemoved()
  host.markDirty()
}

export async function reconcileOpReceipt(
  btree: CowBTree,
  committedReceiptsRoot: PhysicalRef,
  opId: string,
  expectedFingerprint: Uint8Array,
): Promise<ReceiptRecord | undefined> {
  const raw = await btree.get(committedReceiptsRoot, encodeOpIdKey(opId))
  if (!raw) return undefined
  const rec = decodeReceipt(raw)
  if (!bytesEqual(rec.fingerprint, expectedFingerprint)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId fingerprint mismatch")
  }
  return rec
}

/** Sweep previous-epoch open orphans and abandoned FileStages on read-write mount (§7.3). */
export async function sweepRecoveryTrees(
  btree: CowBTree,
  roots: DiskfsRoots,
  currentEpoch: bigint,
  deleteInodeAndBlocks: (ino: InodeId) => Promise<void>,
): Promise<{
  readonly cleaned: boolean
  readonly remainingOrphans: number
  readonly remainingStages: number
}> {
  let cleaned = false
  let remainingOrphans = 0
  for (const entry of await btree.scanAll(roots.openOrphans)) {
    if (decodeOrphan(entry.value).ownerEpoch >= currentEpoch) {
      remainingOrphans++
      continue
    }
    const orphanIno = decodeU64Key(entry.key, KeyTag.ORPHAN)
    const rawInode = await btree.get(roots.inodes, encodeU64Key(KeyTag.INODE, orphanIno))
    if (!rawInode || decodeInode(rawInode).nlink === 0n) {
      await deleteInodeAndBlocks(orphanIno)
    }
    roots.openOrphans = await btree.delete(roots.openOrphans, entry.key)
    cleaned = true
  }
  let remainingStages = 0
  for (const entry of await btree.scanAll(roots.stages)) {
    const rec = decodeStage(entry.value)
    if (rec.ownerEpoch >= currentEpoch) {
      remainingStages++
      continue
    }
    await deleteInodeAndBlocks(rec.ino)
    roots.stages = await btree.delete(roots.stages, entry.key)
    cleaned = true
  }
  return { cleaned, remainingOrphans, remainingStages }
}

export async function recordOperationReceipt(
  host: DiskfsStageHost,
  opId: string,
  fingerprint: Uint8Array,
  bindingDigest: Uint8Array,
  targetIno: InodeId,
  mutationSeq: bigint,
  entryVersion: EntryVersion,
  effect: "published" | "detached-tree" = "published",
): Promise<void> {
  const key = encodeOpIdKey(opId)
  const existing = await host.btree.get(host.roots.receipts, key)
  if (existing) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId already committed")
  }
  host.roots.receipts = await host.btree.put(
    host.roots.receipts,
    key,
    encodeReceipt({
      commitSequence: host.nextCommitSequence(),
      mutationSeq,
      targetIno,
      fingerprint,
      bindingDigest,
      entryVersion,
      effect,
    }),
  )
}

async function recordStageReceipt(
  host: DiskfsStageHost,
  opId: string,
  fingerprint: Uint8Array,
  bindingDigest: Uint8Array,
  targetIno: InodeId,
  mutationSeq: bigint,
  entryVersion: EntryVersion,
): Promise<void> {
  return recordOperationReceipt(
    host,
    opId,
    fingerprint,
    bindingDigest,
    targetIno,
    mutationSeq,
    entryVersion,
    "published",
  )
}
