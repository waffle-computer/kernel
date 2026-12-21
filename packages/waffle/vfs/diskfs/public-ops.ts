import { verifyFill } from "../shared/pending.js"
import type { ArchiveMetadata } from "../archive/format.js"
import { bytesEqual, validateEntryName } from "../bytes.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../errno.js"
import {
  assertUnsealedDirectory,
  assertUnsealedForContent,
  restoreInodeMetadata,
} from "../permissions.js"
import type { TmpfsDriver } from "../tmpfs.js"
import {
  BLOCK_SIZE,
  MAX_FILE_SIZE,
  ROOT_CALLER,
  type DirectoryCursor,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type PendingIdentity,
} from "../types.js"
import {
  INLINE_DATA_MAX_BYTES,
  assertSymlinkTargetFits,
  decodeDirEntry,
  decodeFileBlock,
  decodeInode,
  decodeReceipt,
  encodeFileBlock,
  type DiskInode,
  digestToHex,
} from "./codec.js"
import { Sha256Hasher } from "./crc32.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "./disk.js"
import {
  CorruptDiskError,
  FORMAT_MAJOR_V1,
  LifecycleState,
  isAllZeroBytes,
  selectSuperblock,
  unpackPbn,
  type SuperblockEnvelope,
} from "./format.js"
import {
  KeyTag,
  decodeDirEntryName,
  decodeFileBlockPage,
  encodeDirEntryKey,
  encodeDirEntryPrefix,
  encodeFileBlockKey,
  encodeFileBlockPrefix,
  encodeU64Key,
} from "./keys.js"
import {
  createEmptyRoots,
  declaresVersion1Root,
  decodeRootRecord,
  verifyRootEnvelope,
  type RootRecord,
} from "./root-record.js"
import {
  deleteStageRecord,
  encodeOpIdKey,
  hashBytesSha256,
  recordOperationReceipt,
  writeCompleteFileBlocks,
  type DiskfsStageHost,
  type FileStageHandle,
} from "./stages.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { VfsErrorCode } from "../shared/error-code.js"

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)

export function nowNs(): bigint {
  return BigInt(Date.now()) * 1_000_000n
}

export function assertValidFileRange(offset: bigint, length: bigint): bigint {
  if (offset < 0n || length < 0n) throw new VfsErrnoError(Errno.EINVAL, "Negative file offset")
  const end = offset + length
  if (end > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size")
  return end
}

export function compareWriteItems(a: ExtentWriteBatchItem, b: ExtentWriteBatchItem): number {
  if (a.address.extent !== b.address.extent) return a.address.extent - b.address.extent
  return a.address.block - b.address.block
}

export type VolumeBootstrapResult =
  | {
      readonly fresh: true
      readonly uuid: Uint8Array
      readonly rootRecord: RootRecord
      readonly rootInode: DiskInode
    }
  | {
      readonly fresh: false
      readonly uuid: Uint8Array
      readonly activeSlot: 0 | 1
      readonly commitSequence: bigint
      readonly rootRecord: RootRecord
      readonly effectiveReadOnly: boolean
    }

interface BootstrapOptions {
  readonly formatIfEmpty?: boolean
  readonly readOnly?: boolean
  readonly expectedUuid?: Uint8Array
  readonly rootMode?: number
  readonly uid?: number
  readonly gid?: number
}

async function readInitialSlots(disk: ExtentDisk): Promise<readonly [Uint8Array, Uint8Array]> {
  if (disk.initialMetaSlots) return disk.initialMetaSlots
  const slot0 = new Uint8Array(BLOCK_SIZE)
  const slot1 = new Uint8Array(BLOCK_SIZE)
  await disk.readMeta(0, slot0)
  await disk.readMeta(1, slot1)
  return [slot0, slot1]
}

/** Validate and load existing diskfs superblock + root record, or prepare fresh volume state. */
export async function bootstrapDiskfsVolume(
  disk: ExtentDisk,
  options: BootstrapOptions,
): Promise<VolumeBootstrapResult> {
  const [slot0, slot1] = await readInitialSlots(disk)
  if (isAllZeroBytes(slot0) && isAllZeroBytes(slot1)) return freshVolume(disk, options)

  const selection = selectSuperblock(slot0, slot1, options.expectedUuid)
  const { envelope, activeSlot, forcedReadOnly } = selection
  if (envelope.lifecycle !== LifecycleState.ACTIVE) {
    // A newer format's volume is never reported as one this build may finish deleting.
    if (selection.unsupported)
      throw new CorruptDiskError(VfsErrorCode.UnsupportedFormat, selection.unsupported)
    throw new CorruptDiskError("DELETED_WORKSPACE", "Volume is deleting or deleted")
  }
  const address = unpackPbn(envelope.rootRef.pbn)
  const root = new Uint8Array(BLOCK_SIZE)
  // A read that fails keeps its own error: only the disk can tell a missing block from I/O.
  await disk.read(address, root)
  const effectiveReadOnly =
    Boolean(disk.readOnly) || Boolean(options.readOnly) || Boolean(forcedReadOnly)
  const rootRecord = classifiedRootRecord(root, envelope, selection.unsupported)
  return {
    fresh: false,
    uuid: envelope.uuid,
    activeSlot,
    commitSequence: envelope.commitSequence,
    rootRecord,
    effectiveReadOnly,
  }
}

/**
 * Decode the active root record, reporting UNSUPPORTED_FORMAT (`unsupported`, from a newer
 * major version or unknown incompatible feature) only for a volume a version 1 reader finds
 * intact. The root's checksum and incarnation verify first under any superblock. A root that
 * still declares itself version 1 must then decode in full and match the superblock's
 * high-water mark, so damage there never reads as a newer format; only a root in another
 * layout is opaque to this build.
 */
function classifiedRootRecord(
  page: Uint8Array,
  envelope: SuperblockEnvelope,
  unsupported: string | undefined,
): RootRecord {
  verifyRootEnvelope(page, envelope.rootRef)
  if (unsupported && !declaresVersion1Root(page)) {
    throw new CorruptDiskError(VfsErrorCode.UnsupportedFormat, unsupported)
  }
  const rootRecord = decodeRootRecord(page, envelope.rootRef)
  if (rootRecord.highWaterMark !== envelope.highWaterMark) {
    throw new CorruptDiskError(
      VfsErrorCode.CorruptDisk,
      "Superblock highWaterMark does not match root record",
    )
  }
  if (unsupported) throw new CorruptDiskError(VfsErrorCode.UnsupportedFormat, unsupported)
  return rootRecord
}

/** State for formatting a volume whose superblock slots are both empty. */
function freshVolume(disk: ExtentDisk, options: BootstrapOptions): VolumeBootstrapResult {
  if (!options.formatIfEmpty) {
    throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "No valid superblock found")
  }
  if (disk.readOnly || options.readOnly) {
    throw new VfsErrnoError(Errno.EROFS, "Cannot format a read-only disk")
  }
  const now = nowNs()
  return {
    fresh: true,
    uuid: freshVolumeUuid(options.expectedUuid),
    rootRecord: {
      version: FORMAT_MAJOR_V1,
      incarnation: 1n,
      nextIno: 2n,
      nextIncarnation: 2n,
      mutationSeq: 0n,
      ownerEpoch: 1n,
      allocatedBlocks: 0n,
      highWaterMark: 0n,
      roots: createEmptyRoots(),
      borrowedBlocks: 0,
    },
    rootInode: {
      ino: 1n,
      generation: 1n,
      kind: NodeKinds.DIRECTORY,
      mode: (options.rootMode ?? 0o755) & 0o7777,
      uid: options.uid ?? 0,
      gid: options.gid ?? 0,
      nlink: 2n,
      size: 0n,
      blocks: 0n,
      atimeNs: now,
      mtimeNs: now,
      ctimeNs: now,
      contentVersion: 1n,
      metadataVersion: 1n,
      dirRevision: 1n,
      inodeSealed: false,
      treeSealed: false,
    },
  }
}

function freshVolumeUuid(expectedUuid: Uint8Array | undefined): Uint8Array {
  if (expectedUuid) {
    if (expectedUuid.byteLength !== 16 || isAllZeroBytes(expectedUuid)) {
      throw new VfsErrnoError(Errno.EINVAL, "expectedUuid must be 16 non-zero bytes")
    }
    return new Uint8Array(expectedUuid)
  }
  const generated = new Uint8Array(16)
  crypto.getRandomValues(generated)
  generated[6] = (generated[6]! & 0x0f) | 0x40
  generated[8] = (generated[8]! & 0x3f) | 0x80
  return generated
}

const opBindingEncoder = new TextEncoder()

function updateLengthPrefixed(hasher: Sha256Hasher, bytes: Uint8Array): void {
  const lenBuf = new Uint8Array(4)
  new DataView(lenBuf.buffer).setUint32(0, bytes.byteLength, true)
  hasher.update(lenBuf)
  if (bytes.byteLength > 0) hasher.update(bytes)
}

function makeOpBinding(
  tag: string,
  parentIno: InodeId,
  name: Uint8Array,
  extra?: Uint8Array,
  linkChainTag?: string,
): Uint8Array {
  const h = new Sha256Hasher()
  updateLengthPrefixed(h, opBindingEncoder.encode(tag))
  const buf = new Uint8Array(8)
  new DataView(buf.buffer).setBigUint64(0, parentIno, true)
  h.update(buf)
  updateLengthPrefixed(h, name)
  updateLengthPrefixed(h, extra ?? new Uint8Array(0))
  updateLengthPrefixed(h, linkChainTag ? opBindingEncoder.encode(linkChainTag) : new Uint8Array(0))
  return h.digest()
}

function appendLinkChainTag(version: EntryVersion, linkChainTag?: string): EntryVersion {
  if (!linkChainTag) return version
  return { ...version, entry: `${version.entry}${linkChainTag}` }
}

/** Internal owner-authorized archive metadata/seal restoration on DiskfsDriver (§16.2). */
export async function restoreDiskfsArchiveMetadata(
  host: DiskfsStageHost,
  ino: InodeId,
  meta: ArchiveMetadata,
): Promise<void> {
  const node = await host.requireInode(ino)
  restoreInodeMetadata(node, meta)
  node.metadataVersion = host.nextMetadataVersion(node.metadataVersion)
  await host.putInode(node)
  host.markDirty()
}

export interface DiskfsReplaceContentOptions {
  readonly fill?: PendingIdentity
  readonly expectEntry?: EntryVersion
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly opId?: string
  readonly linkChainTag?: string
}

export interface DiskfsReplaceSymlinkOptions {
  readonly exclusive?: boolean
  readonly expectEntry?: EntryVersion
  readonly preconditionsVerified?: boolean
  readonly opId?: string
  readonly linkChainTag?: string
}

export interface SealedExternalLinkRef {
  readonly targetIno: InodeId
  readonly fileIdentity: string
}

export interface DiskfsPublishTreeOptions {
  readonly exclusive: boolean
  readonly opId?: string
  readonly linkChainTag?: string
  readonly externalLinks?: ReadonlyMap<InodeId, SealedExternalLinkRef>
}

export interface DiskfsUnpublishTreeOptions {
  readonly expectEntry: EntryVersion
  readonly opId: string
  readonly linkChainTag?: string
}

export interface DiskfsPublicOpResult {
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly inode?: InodeRecord
  readonly entryVersion: EntryVersion
  readonly replayed?: boolean
  readonly replayedDurable?: boolean
  readonly replayedCommit?: bigint
}

async function checkReplaceContentReceipt(
  host: DiskfsStageHost,
  binding: Uint8Array,
  opId: string | undefined,
  stage?: FileStageHandle,
): Promise<DiskfsPublicOpResult | undefined> {
  if (opId === undefined) return undefined
  const key = encodeOpIdKey(opId)
  const existingRec = await host.btree.get(host.roots.receipts, key)
  if (!existingRec) return undefined
  const rec = decodeReceipt(existingRec)
  if (!bytesEqual(rec.bindingDigest, binding)) {
    throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId content or target mismatch")
  }
  const committedRec = await host.btree.get(host.committedReceiptsRoot, key)
  // Idempotent retry: delete any unused stage and replay the stored receipt without touching
  // live inodes. The caller closes the stage once the operation is visible.
  if (stage) await deleteStageRecord(host, stage)
  return {
    mutationSeq: rec.mutationSeq,
    targetIno: rec.targetIno,
    entryVersion: rec.entryVersion,
    replayed: true,
    replayedDurable: committedRec !== undefined,
    replayedCommit: rec.commitSequence,
  }
}

async function validateReplaceContentTarget(
  host: DiskfsStageHost,
  parentIno: InodeId,
  name: Uint8Array,
  size: bigint,
  contentDigest: Uint8Array,
  options: DiskfsReplaceContentOptions,
): Promise<{
  readonly dirEntry: ReturnType<typeof decodeDirEntry>
  readonly target: DiskInode
  readonly filling: boolean
  readonly inline: boolean
}> {
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  )
  if (!existingRaw) throw new VfsErrnoError(Errno.ENOENT, "replaceContent target does not exist")
  const dirEntry = decodeDirEntry(existingRaw)
  if (options.expectEntry) {
    await host.assertFullEntryVersion(parentIno, existingRaw, options.expectEntry)
  }
  const target = await host.requireInode(dirEntry.targetIno)
  if (target.kind !== NodeKinds.FILE) {
    throw new VfsErrnoError(Errno.EISDIR, "replaceContent requires a regular file")
  }
  assertUnsealedForContent(host.toRecord(target))
  if (options.ifSize !== undefined && target.size !== options.ifSize) {
    throw new VfsErrnoError(Errno.EAGAIN, "Target file size mismatch (ifSize)")
  }
  if (options.ifSingleLink && target.nlink > 1n) {
    throw new VfsErrnoError(Errno.EAGAIN, "Target has multiple hardlinks (ifSingleLink)")
  }
  const filling = options.fill !== undefined
  if (filling) {
    verifyFill(host.toRecord(target), options.fill, size, digestToHex(contentDigest))
  }
  // Give even a short pending file a real block. Its advertised st_blocks survives the fill.
  const inline = size <= BigInt(INLINE_DATA_MAX_BYTES) && (!filling || !size)
  return { dirEntry, target, filling, inline }
}

async function finalizeReplaceContentTarget(
  host: DiskfsStageHost,
  parentIno: InodeId,
  dirEntry: ReturnType<typeof decodeDirEntry>,
  target: DiskInode,
  size: bigint,
  contentDigest: Uint8Array,
  binding: Uint8Array,
  filling: boolean,
  options: DiskfsReplaceContentOptions,
  stageCleanup?: { readonly inode: InodeId; readonly stageId: bigint },
): Promise<DiskfsPublicOpResult> {
  target.size = size
  target.verifiedDigest = new Uint8Array(contentDigest)
  delete target.pending
  if (!filling) {
    const now = nowNs()
    target.mtimeNs = now
    target.ctimeNs = now
    target.contentVersion = host.nextContentVersion(target.contentVersion)
    target.metadataVersion = host.nextMetadataVersion(target.metadataVersion)
  }
  await host.putInode(target)

  if (stageCleanup) {
    // Remove stage inode & stage registry entry (its data blocks are now owned by target.ino)
    await host.deleteInodeAndBlocks(stageCleanup.inode)
    host.roots.stages = await host.btree.delete(
      host.roots.stages,
      encodeU64Key(KeyTag.STAGE, stageCleanup.stageId),
    )
    host.onStageRemoved()
  }

  const mutSeq = host.nextMutationSeq()
  const rec = host.toRecord(target)
  const entryVersion = appendLinkChainTag(
    {
      file: rec.fileIdentity,
      entry: host.formatEntryVersion(parentIno, dirEntry.entryVersion),
      content: rec.contentVersion,
      metadata: rec.metadataVersion,
    },
    options.linkChainTag,
  )
  if (options.opId !== undefined) {
    await recordOperationReceipt(
      host,
      options.opId,
      new Uint8Array(0),
      binding,
      target.ino,
      mutSeq,
      entryVersion,
      "published",
    )
  }
  host.markDirty()
  return { mutationSeq: mutSeq, targetIno: rec.ino, inode: rec, entryVersion }
}

/**
 * Atomically replace an existing unsealed regular file's contents from a finished FileStage
 * using CoW B+tree re-keying (zero intermediate truncated state, durable receipt on opId).
 */
export async function applyDiskfsReplaceContent(
  host: DiskfsStageHost,
  stage: FileStageHandle,
  parentIno: InodeId,
  name: Uint8Array,
  options: DiskfsReplaceContentOptions,
): Promise<DiskfsPublicOpResult> {
  validateEntryName(name)
  const contentDigest = stage.contentHash.digest()
  const binding = makeOpBinding(
    "replaceContent",
    parentIno,
    name,
    contentDigest,
    options.linkChainTag,
  )
  const replayed = await checkReplaceContentReceipt(host, binding, options.opId, stage)
  if (replayed) return replayed

  const { dirEntry, target, filling, inline } = await validateReplaceContentTarget(
    host,
    parentIno,
    name,
    stage.size,
    contentDigest,
    options,
  )
  // Finalize stage tail into stage's own fileBlocks first when paged
  const stageNode = await host.requireInode(stage.inode)
  if (stage.tailUsed > 0 && !inline) {
    const pageIdx = (stage.size - BigInt(stage.tailUsed)) / BLOCK_SIZE_BIG
    const block = new Uint8Array(BLOCK_SIZE)
    block.set(stage.tail.subarray(0, stage.tailUsed), 0)
    const ref = await host.allocateDataBlock(block)
    host.roots.fileBlocks = await host.btree.put(
      host.roots.fileBlocks,
      encodeFileBlockKey(stage.inode, pageIdx),
      encodeFileBlock({ ref }),
    )
  }

  // Drop target's old fileBlocks prefix and re-key stage's fileBlocks onto target.ino
  host.roots.fileBlocks = await host.btree.deletePrefix(
    host.roots.fileBlocks,
    encodeFileBlockPrefix(target.ino),
  )
  if (inline) {
    target.inlineData = stage.tailUsed > 0 ? stage.tail.slice(0, stage.tailUsed) : new Uint8Array(0)
    target.blocks = 0n
  } else {
    delete target.inlineData
    target.blocks = await rekeyStageBlocks(host, stage.inode, target.ino)
  }

  return finalizeReplaceContentTarget(
    host,
    parentIno,
    dirEntry,
    target,
    stage.size,
    contentDigest,
    binding,
    filling,
    options,
    { inode: stageNode.ino, stageId: stage.stageId },
  )
}

/**
 * Atomically replace an existing unsealed regular file's contents from complete bytes in one
 * savepoint without opening a FileStage (zero stage records, identical receipt binding).
 */
export async function applyDiskfsReplaceContentComplete(
  host: DiskfsStageHost,
  bytes: Uint8Array,
  parentIno: InodeId,
  name: Uint8Array,
  options: DiskfsReplaceContentOptions,
): Promise<DiskfsPublicOpResult> {
  validateEntryName(name)
  const size = BigInt(bytes.byteLength)
  if (size > MAX_FILE_SIZE) throw new VfsErrnoError(Errno.EFBIG, "File offset exceeds maximum size")
  const contentDigest = hashBytesSha256(bytes)
  const binding = makeOpBinding(
    "replaceContent",
    parentIno,
    name,
    contentDigest,
    options.linkChainTag,
  )
  const replayed = await checkReplaceContentReceipt(host, binding, options.opId)
  if (replayed) return replayed

  const { dirEntry, target, filling, inline } = await validateReplaceContentTarget(
    host,
    parentIno,
    name,
    size,
    contentDigest,
    options,
  )
  host.roots.fileBlocks = await host.btree.deletePrefix(
    host.roots.fileBlocks,
    encodeFileBlockPrefix(target.ino),
  )
  if (inline) {
    target.inlineData = new Uint8Array(bytes)
    target.blocks = 0n
  } else {
    delete target.inlineData
    target.blocks = await writeCompleteFileBlocks(host, target.ino, bytes)
  }

  return finalizeReplaceContentTarget(
    host,
    parentIno,
    dirEntry,
    target,
    size,
    contentDigest,
    binding,
    filling,
    options,
  )
}

async function rekeyStageBlocks(
  host: DiskfsStageHost,
  stageIno: InodeId,
  targetIno: InodeId,
): Promise<bigint> {
  let copiedBlocks = 0n
  const stagePrefix = encodeFileBlockPrefix(stageIno)
  let afterKey: Uint8Array | undefined
  while (true) {
    const batch = await host.btree.scanPrefix(host.roots.fileBlocks, stagePrefix, afterKey, 128)
    const rekeyed = batch.map(({ key, value }) => ({
      key: encodeFileBlockKey(targetIno, decodeFileBlockPage(key)),
      value: encodeFileBlock(decodeFileBlock(value)),
    }))
    host.roots.fileBlocks = await host.btree.putSortedBatch(host.roots.fileBlocks, rekeyed)
    copiedBlocks += BigInt(batch.length)
    if (batch.length < 128) break
    afterKey = batch[batch.length - 1]!.key
  }
  return copiedBlocks * BigInt(BLOCK_SIZE / 512)
}

function encodeReplaceSymlinkExtra(
  targetBytes: Uint8Array,
  options: { readonly exclusive?: boolean; readonly expectEntry?: EntryVersion },
): Uint8Array {
  let conditionKind = "unconditional"
  if (options.exclusive) conditionKind = "exclusive"
  else if (options.expectEntry) conditionKind = "ifVersion"
  const casParts = [
    conditionKind,
    options.expectEntry?.file ?? "",
    options.expectEntry?.entry ?? "",
    options.expectEntry?.content ?? "",
    options.expectEntry?.metadata ?? "",
  ].join("\0")
  const casBytes = opBindingEncoder.encode(casParts)
  const out = new Uint8Array(4 + targetBytes.byteLength + casBytes.byteLength)
  new DataView(out.buffer).setUint32(0, targetBytes.byteLength, true)
  out.set(targetBytes, 4)
  out.set(casBytes, 4 + targetBytes.byteLength)
  return out
}

/** Atomically replace a symlink entry (never following final name) and persist a durable receipt. */
export async function applyDiskfsReplaceSymlinkWithReceipt(
  host: DiskfsStageHost,
  parentIno: InodeId,
  name: Uint8Array,
  targetBytes: Uint8Array,
  options: {
    readonly exclusive?: boolean
    readonly expectEntry?: EntryVersion
    readonly preconditionsVerified?: boolean
    readonly opId?: string
    readonly linkChainTag?: string
  },
): Promise<DiskfsPublicOpResult> {
  validateEntryName(name)
  assertSymlinkTargetFits(targetBytes)
  const binding = makeOpBinding(
    "replaceSymlink",
    parentIno,
    name,
    encodeReplaceSymlinkExtra(targetBytes, options),
    options.linkChainTag,
  )
  if (options.opId !== undefined) {
    const key = encodeOpIdKey(options.opId)
    const existingRec = await host.btree.get(host.roots.receipts, key)
    if (existingRec) {
      const rec = decodeReceipt(existingRec)
      if (!bytesEqual(rec.bindingDigest, binding)) {
        throw new VfsErrnoError(Errno.EINVAL, "RECEIPT_CONFLICT: opId symlink target mismatch")
      }
      const committedRec = await host.btree.get(host.committedReceiptsRoot, key)
      return {
        mutationSeq: rec.mutationSeq,
        targetIno: rec.targetIno,
        entryVersion: rec.entryVersion,
        replayed: true,
        replayedDurable: committedRec !== undefined,
        replayedCommit: rec.commitSequence,
      }
    }
  }
  const parent = await host.requireDirectory(parentIno)
  assertUnsealedDirectory(host.toRecord(parent))
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  )
  if (!options.preconditionsVerified) {
    if (options.exclusive && existingRaw) {
      throw new VfsErrnoError(Errno.EEXIST, "Symlink destination already exists")
    }
    if (options.expectEntry) {
      await host.assertFullEntryVersion(parentIno, existingRaw, options.expectEntry)
    }
  }
  if (existingRaw && decodeDirEntry(existingRaw).kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EISDIR, "Cannot replace directory with symlink")
  }
  const now = nowNs()
  const ino = host.allocIno()
  const node: DiskInode = {
    ino,
    generation: host.allocIncarnation(),
    kind: NodeKinds.SYMLINK,
    mode: 0o777,
    uid: 0,
    gid: 0,
    nlink: 1n,
    size: BigInt(targetBytes.byteLength),
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
    dirRevision: 1n,
    inodeSealed: false,
    treeSealed: false,
    inlineData: new Uint8Array(targetBytes),
  }
  await host.putInode(node)
  const entrySeq = existingRaw
    ? (await host.replaceEntry(parent, name, decodeDirEntry(existingRaw).targetIno, node)).entrySeq
    : await host.attachEntry(parent, name, node)
  const mutSeq = host.nextMutationSeq()
  const rec = host.toRecord(node)
  const entryVersion = appendLinkChainTag(
    {
      file: rec.fileIdentity,
      entry: host.formatEntryVersion(parentIno, entrySeq),
      content: rec.contentVersion,
      metadata: rec.metadataVersion,
    },
    options.linkChainTag,
  )
  if (options.opId !== undefined) {
    await recordOperationReceipt(
      host,
      options.opId,
      new Uint8Array(0),
      binding,
      ino,
      mutSeq,
      entryVersion,
      "published",
    )
  }
  host.markDirty()
  return { mutationSeq: mutSeq, targetIno: rec.ino, inode: rec, entryVersion }
}

/**
 * Atomically build and attach a sealed directory tree on DiskfsDriver inside CoW transaction:
 * every inode gets `inodeSealed = true`, every directory gets `treeSealed = true`, and the
 * root entry `(parentIno, name)` is attached only after the full subtree is built!
 */
export async function applyDiskfsPublishSealedTree(
  host: DiskfsStageHost,
  parentIno: InodeId,
  name: Uint8Array,
  source: TmpfsDriver,
  options: {
    readonly exclusive: boolean
    readonly opId?: string
    readonly linkChainTag?: string
    readonly externalLinks?: ReadonlyMap<InodeId, SealedExternalLinkRef>
  },
): Promise<DiskfsPublicOpResult> {
  validateEntryName(name)
  if (!options.exclusive) {
    throw new VfsErrnoError(Errno.EINVAL, "publishTree requires exclusive: true")
  }
  const parent = await host.requireDirectory(parentIno)
  assertUnsealedDirectory(host.toRecord(parent))
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  )
  if (existingRaw) {
    throw new VfsErrnoError(Errno.EEXIST, "publishTree destination already exists")
  }

  const copiedNonDirs = new Map<InodeId, DiskInode>()
  const destInodesByDestId = new Map<InodeId, DiskInode>()
  const rootDirNode = await copyTmpfsDirToDiskfsSealed(
    host,
    source,
    source.rootInode,
    copiedNonDirs,
    destInodesByDestId,
    options.externalLinks,
  )
  const entrySeq = await host.attachEntry(parent, name, rootDirNode)
  const mutSeq = host.nextMutationSeq()
  const rec = host.toRecord(rootDirNode)
  const entryVersion = appendLinkChainTag(
    {
      file: rec.fileIdentity,
      entry: host.formatEntryVersion(parentIno, entrySeq),
      content: rec.contentVersion,
      metadata: rec.metadataVersion,
    },
    options.linkChainTag,
  )
  if (options.opId !== undefined) {
    await recordOperationReceipt(
      host,
      options.opId,
      new Uint8Array(0),
      makeOpBinding("publishTree", parentIno, name, undefined, options.linkChainTag),
      rootDirNode.ino,
      mutSeq,
      entryVersion,
      "published",
    )
  }
  host.markDirty()
  return { mutationSeq: mutSeq, targetIno: rec.ino, inode: rec, entryVersion }
}

/**
 * Atomically validate and detach a published `treeSealed` directory from `parentIno`,
 * retiring its subtree and persisting a durable `detached-tree` receipt under `opId`.
 */
export async function applyDiskfsUnpublishSealedTree(
  host: DiskfsStageHost,
  parentIno: InodeId,
  name: Uint8Array,
  options: {
    readonly expectEntry: EntryVersion
    readonly opId: string
    readonly linkChainTag?: string
  },
): Promise<{
  readonly mutationSeq: bigint
  readonly targetIno: InodeId
  readonly removed: EntryVersion
}> {
  validateEntryName(name)
  const parent = await host.requireDirectory(parentIno)
  assertUnsealedDirectory(host.toRecord(parent))
  const existingRaw = await host.btree.get(
    host.roots.dirEntries,
    encodeDirEntryKey(parentIno, name),
  )
  await host.assertFullEntryVersion(parentIno, existingRaw, options.expectEntry)
  const dirEntry = decodeDirEntry(existingRaw!)
  const target = await host.requireInode(dirEntry.targetIno)
  if (target.kind !== NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.ENOTDIR, "unpublishTree target must be a directory")
  }
  if (!target.treeSealed) {
    throw new VfsErrnoError(Errno.EPERM, "unpublishTree target is not a published sealed tree")
  }

  // Detach the published root directory from parent. If any process holds an open
  // capability/preopen on this tree (e.g. `waffle:resources`), `detachEntry` retains
  // the root in `openOrphans` with all unopened descendant entries intact until its
  // last pin drops; otherwise `detachEntry` reclaims the unpinned subtree immediately.
  await host.detachEntry(parent, name, target.ino)

  const mutSeq = host.nextMutationSeq()
  const removed = appendLinkChainTag(options.expectEntry, options.linkChainTag)
  await recordOperationReceipt(
    host,
    options.opId,
    new Uint8Array(0),
    makeOpBinding("unpublishTree", parentIno, name, undefined, options.linkChainTag),
    target.ino,
    mutSeq,
    removed,
    "detached-tree",
  )
  host.markDirty()
  return { mutationSeq: mutSeq, targetIno: target.ino, removed }
}

async function copyTmpfsDirToDiskfsSealed(
  host: DiskfsStageHost,
  source: TmpfsDriver,
  srcDirIno: InodeId,
  copiedNonDirs: Map<InodeId, DiskInode>,
  destInodesByDestId: Map<InodeId, DiskInode>,
  externalLinks?: ReadonlyMap<InodeId, SealedExternalLinkRef>,
): Promise<DiskInode> {
  const srcRec = await source.getattr(ROOT_CALLER, srcDirIno)
  const now = nowNs()
  const dirNode: DiskInode = {
    ino: host.allocIno(),
    generation: host.allocIncarnation(),
    kind: NodeKinds.DIRECTORY,
    mode: srcRec.mode & 0o7777,
    uid: srcRec.uid,
    gid: srcRec.gid,
    nlink: 2n,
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
  await host.putInode(dirNode)

  let cursor: DirectoryCursor = {}
  while (true) {
    const page = await source.readDirectory(ROOT_CALLER, srcDirIno, cursor, 128)
    for (const entry of page.entries) {
      const childRec = await source.getattr(ROOT_CALLER, entry.ino)
      const childNode = await copyTmpfsNodeToDiskfsSealed(
        host,
        source,
        childRec,
        copiedNonDirs,
        destInodesByDestId,
        externalLinks,
      )
      await host.attachEntry(dirNode, entry.name, childNode)
    }
    if (page.done || !page.nextCursor) break
    cursor = page.nextCursor
  }

  // Seal directory AFTER attaching all children
  dirNode.inodeSealed = true
  dirNode.treeSealed = true
  await host.putInode(dirNode)
  return dirNode
}

async function copyTmpfsNodeToDiskfsSealed(
  host: DiskfsStageHost,
  source: TmpfsDriver,
  srcRec: InodeRecord,
  copiedNonDirs: Map<InodeId, DiskInode>,
  destInodesByDestId: Map<InodeId, DiskInode>,
  externalLinks?: ReadonlyMap<InodeId, SealedExternalLinkRef>,
): Promise<DiskInode> {
  if (srcRec.kind === NodeKinds.DIRECTORY) {
    return copyTmpfsDirToDiskfsSealed(
      host,
      source,
      srcRec.ino,
      copiedNonDirs,
      destInodesByDestId,
      externalLinks,
    )
  }
  const existing = copiedNonDirs.get(srcRec.ino)
  if (existing) {
    const canonical = destInodesByDestId.get(existing.ino) ?? existing
    canonical.nlink++
    canonical.ctimeNs = nowNs()
    canonical.metadataVersion = host.nextMetadataVersion(canonical.metadataVersion)
    await host.putInode(canonical)
    return canonical
  }
  const extLink = externalLinks?.get(srcRec.ino)
  if (extLink) {
    return linkExistingSealedDiskInode(host, srcRec.ino, extLink, copiedNonDirs, destInodesByDestId)
  }

  const now = nowNs()
  const ino = host.allocIno()
  if (srcRec.kind === NodeKinds.SYMLINK) {
    const link = await source.readlink(ROOT_CALLER, srcRec.ino)
    const sym: DiskInode = {
      ino,
      generation: host.allocIncarnation(),
      kind: NodeKinds.SYMLINK,
      mode: 0o777,
      uid: srcRec.uid,
      gid: srcRec.gid,
      nlink: 1n,
      size: BigInt(link.target.byteLength),
      blocks: 0n,
      atimeNs: now,
      mtimeNs: now,
      ctimeNs: now,
      contentVersion: host.nextContentVersion(),
      metadataVersion: host.nextMetadataVersion(),
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: false,
      inlineData: new Uint8Array(link.target),
    }
    await host.putInode(sym)
    copiedNonDirs.set(srcRec.ino, sym)
    return sym
  }

  const filePayload = await writeSealedFilePayload(host, source, srcRec, ino)
  const node: DiskInode = {
    ino,
    generation: host.allocIncarnation(),
    kind: srcRec.kind,
    mode: srcRec.mode & 0o7777,
    uid: srcRec.uid,
    gid: srcRec.gid,
    nlink: 1n,
    size: srcRec.size,
    blocks: filePayload.blocks,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    contentVersion: host.nextContentVersion(),
    metadataVersion: host.nextMetadataVersion(),
    dirRevision: 1n,
    inodeSealed: true,
    treeSealed: false,
    ...(filePayload.inlineData !== undefined ? { inlineData: filePayload.inlineData } : {}),
  }
  await host.putInode(node)
  copiedNonDirs.set(srcRec.ino, node)
  return node
}

async function linkExistingSealedDiskInode(
  host: DiskfsStageHost,
  srcIno: InodeId,
  extLink: SealedExternalLinkRef,
  copiedNonDirs: Map<InodeId, DiskInode>,
  destInodesByDestId: Map<InodeId, DiskInode>,
): Promise<DiskInode> {
  let target = destInodesByDestId.get(extLink.targetIno)
  if (!target) {
    target = await host.requireInode(extLink.targetIno).catch((error: unknown) => {
      // Only a missing target is stale; a disk failure, such as lost storage, answers as itself.
      if (!isVfsErrnoError(error) || error.errno !== Errno.ENOENT) throw error
      throw new VfsErrnoError(Errno.ESTALE, "Linked sealed store inode no longer exists")
    })
    destInodesByDestId.set(target.ino, target)
  }
  if (host.toRecord(target).fileIdentity !== extLink.fileIdentity) {
    throw new VfsErrnoError(Errno.ESTALE, "Linked sealed store inode identity mismatch")
  }
  if (target.kind === NodeKinds.DIRECTORY) {
    throw new VfsErrnoError(Errno.EPERM, "Cannot hardlink directory into TreeStage")
  }
  if (!target.inodeSealed) {
    throw new VfsErrnoError(Errno.EPERM, "TreeStage linkFrom requires an inode-sealed target")
  }
  target.nlink++
  target.ctimeNs = nowNs()
  target.metadataVersion = host.nextMetadataVersion(target.metadataVersion)
  await host.putInode(target)
  // Clear any open-orphan entry in the same transaction so releasing the pin or crash
  // recovery cannot reclaim an inode that now has a live durable directory link.
  const orphanKey = encodeU64Key(KeyTag.ORPHAN, target.ino)
  if (await host.btree.get(host.roots.openOrphans, orphanKey)) {
    host.roots.openOrphans = await host.btree.delete(host.roots.openOrphans, orphanKey)
    host.onOrphanRemoved()
  }
  copiedNonDirs.set(srcIno, target)
  return target
}

async function writeSealedFilePayload(
  host: DiskfsStageHost,
  source: TmpfsDriver,
  srcRec: InodeRecord,
  destIno: InodeId,
): Promise<{ readonly inlineData?: Uint8Array; readonly blocks: bigint }> {
  if (srcRec.kind !== NodeKinds.FILE) return { blocks: 0n }
  if (srcRec.size === 0n) return { inlineData: new Uint8Array(0), blocks: 0n }
  const raw = new Uint8Array(Number(srcRec.size))
  await source.readRange(ROOT_CALLER, srcRec.ino, 0n, raw)
  if (raw.byteLength <= INLINE_DATA_MAX_BYTES) {
    return { inlineData: raw, blocks: 0n }
  }
  let blocks = 0n
  const totalPages = Math.ceil(raw.byteLength / BLOCK_SIZE)
  for (let p = 0; p < totalPages; p++) {
    const block = new Uint8Array(BLOCK_SIZE)
    const start = p * BLOCK_SIZE
    block.set(raw.subarray(start, Math.min(raw.byteLength, start + BLOCK_SIZE)), 0)
    const ref = await host.allocateDataBlock(block)
    host.roots.fileBlocks = await host.btree.put(
      host.roots.fileBlocks,
      encodeFileBlockKey(destIno, BigInt(p)),
      encodeFileBlock({ ref }),
    )
    blocks += BigInt(BLOCK_SIZE / 512)
  }
  return { blocks }
}

/**
 * Reclaim a detached (unpinned, nlink === 0) inode; if it is a directory, iteratively detach
 * all unpinned descendant subtrees bottom-up while preserving any still-pinned child directories
 * intact in `openOrphans` until their own pins drop. Returns `false` if a concurrent open pinned
 * `ino` before reclamation began.
 */
export async function reclaimDetachedSubtreeIfDir(
  host: DiskfsStageHost,
  ino: InodeId,
): Promise<boolean> {
  const raw = await host.btree.get(host.roots.inodes, encodeU64Key(KeyTag.INODE, ino))
  if (!raw) return true
  const decoded = decodeInode(raw)
  if (decoded.nlink > 0n) return true
  // The claim keeps a concurrent open from pinning the inode while its deletion is under way.
  if (!host.beginReclaiming(ino)) return false
  try {
    if (decoded.kind === NodeKinds.DIRECTORY) await deleteSubtreeChildrenFromDiskfs(host, ino)
    await host.deleteInodeAndBlocks(ino)
    return true
  } finally {
    host.endReclaiming(ino)
  }
}

async function deleteSubtreeChildrenFromDiskfs(
  host: DiskfsStageHost,
  rootDirIno: InodeId,
): Promise<void> {
  // Claim each descendant directory TOP-DOWN BEFORE descending into its children and hold
  // every claim until deletion completes. If a concurrent open pins a directory before its
  // claim, skip that directory AND its entire subtree so `detachEntry` preserves it intact.
  const postOrder: InodeId[] = []
  const claimedChildren: InodeId[] = []
  const visitStack: InodeId[] = [rootDirIno]
  try {
    while (visitStack.length > 0) {
      const dirIno = visitStack.pop()!
      postOrder.push(dirIno)
      await collectAndClaimChildDirs(host, dirIno, visitStack, claimedChildren)
    }
    for (let i = postOrder.length - 1; i >= 0; i--) {
      await detachAllDirEntries(host, postOrder[i]!)
    }
  } finally {
    for (const dirIno of claimedChildren) {
      host.endReclaiming(dirIno)
    }
  }
}

async function collectAndClaimChildDirs(
  host: DiskfsStageHost,
  dirIno: InodeId,
  visitStack: InodeId[],
  claimedChildren: InodeId[],
): Promise<void> {
  const prefix = encodeDirEntryPrefix(dirIno)
  let afterKey: Uint8Array | undefined
  while (true) {
    const batch = await host.btree.scanPrefix(host.roots.dirEntries, prefix, afterKey, 128)
    for (const entry of batch) {
      const child = decodeDirEntry(entry.value)
      if (child.kind !== NodeKinds.DIRECTORY || !host.beginReclaiming(child.targetIno)) continue
      claimedChildren.push(child.targetIno)
      visitStack.push(child.targetIno)
    }
    if (batch.length < 128) break
    afterKey = batch[batch.length - 1]!.key
  }
}

async function detachAllDirEntries(host: DiskfsStageHost, dirIno: InodeId): Promise<void> {
  const dir = await host.requireInode(dirIno)
  const prefix = encodeDirEntryPrefix(dirIno)
  while (true) {
    const batch = await host.btree.scanPrefix(host.roots.dirEntries, prefix, undefined, 128)
    if (batch.length === 0) break
    for (const entry of batch) {
      const name = decodeDirEntryName(entry.key)
      const child = decodeDirEntry(entry.value)
      await host.detachEntry(dir, name, child.targetIno)
    }
  }
}
