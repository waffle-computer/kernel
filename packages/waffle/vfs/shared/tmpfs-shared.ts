import { pendingBlocks } from "./pending.js"
import { FILE_SEAL_ALL, FileSeal } from "../../core/wasi/memfd-seals.js"
import { bytesToKey } from "../bytes.js"
import { Errno, VfsErrnoError } from "../errno.js"
import {
  BLOCK_SIZE,
  type ContextKey,
  type EntryVersion,
  type InodeId,
  type InodeRecord,
  type NodeKind,
} from "../types.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { readSparsePages, type CowPage, type TmpfsBudget } from "../tmpfs-budget.js"
import type { InodeSemaphore } from "./tmpfs-semaphore.js"

const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)
const EXEC_MODE_BITS = 0o111
const SEAL_EXEC_WX_SEALS = FileSeal.SHRINK | FileSeal.GROW | FileSeal.WRITE | FileSeal.FUTURE_WRITE

/** Active shared-memory mapping authoritative for `[0, length)` of a tmpfs regular file. */
export interface TmpfsActiveMapping {
  readonly id: number
  readonly producer: ContextKey
  readonly addr: number
  readonly length: number
  readonly generation: number
  readonly pinned: boolean
  readBytes(offset: number, into: Uint8Array, length: number): void
  writeBytes(offset: number, src: Uint8Array): void
  zeroRange(offset: number, length: number): void
  waitUnpinned(): Promise<void>
}

export interface TmpfsSharedNode {
  mode: number
  size: bigint
  readonly sealable: boolean
  fileSeals: number
  activeMapping: TmpfsActiveMapping | undefined
  /** Set while a process is attached to the file as a named semaphore. */
  semaphore?: InodeSemaphore | undefined
  readonly pages: Map<number, CowPage>
}

export function getNodeSeals(node: TmpfsSharedNode): number {
  if (!node.sealable) throw new VfsErrnoError(Errno.EINVAL, "File does not support sealing")
  return node.fileSeals
}

export function applyNodeSeals(node: TmpfsSharedNode, seals: number): void {
  if (!node.sealable) throw new VfsErrnoError(Errno.EINVAL, "File does not support sealing")
  if ((seals & ~FILE_SEAL_ALL) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Unknown file seal bit")
  }
  if ((node.fileSeals & FileSeal.SEAL) !== 0) {
    throw new VfsErrnoError(Errno.EPERM, "File seals are locked by F_SEAL_SEAL")
  }
  let effectiveSeals = seals
  if ((effectiveSeals & FileSeal.EXEC) !== 0 && (node.mode & EXEC_MODE_BITS) !== 0) {
    effectiveSeals |= SEAL_EXEC_WX_SEALS
  }
  if ((effectiveSeals & FileSeal.WRITE) !== 0 && (node.activeMapping || node.semaphore)) {
    throw new VfsErrnoError(
      Errno.EBUSY,
      "Cannot apply F_SEAL_WRITE while a shared mapping or semaphore is active",
    )
  }
  node.fileSeals |= effectiveSeals
}

export function assertChmodAllowedBySeals(
  node: Pick<TmpfsSharedNode, "mode" | "fileSeals">,
  nextMode: number,
): void {
  if ((node.fileSeals & FileSeal.EXEC) !== 0 && ((nextMode ^ node.mode) & EXEC_MODE_BITS) !== 0) {
    throw new VfsErrnoError(Errno.EPERM, "File execute bits are sealed by F_SEAL_EXEC")
  }
}

export function assertWriteAllowedBySeals(node: TmpfsSharedNode): void {
  if ((node.fileSeals & (FileSeal.WRITE | FileSeal.FUTURE_WRITE)) !== 0) {
    throw new VfsErrnoError(Errno.EPERM, "File is sealed against writes")
  }
}

export function assertTruncateAllowedBySeals(node: TmpfsSharedNode, nextSize: bigint): void {
  if (nextSize < node.size && (node.fileSeals & FileSeal.SHRINK) !== 0) {
    throw new VfsErrnoError(Errno.EPERM, "File is sealed against shrinking")
  }
  if (nextSize > node.size && (node.fileSeals & FileSeal.GROW) !== 0) {
    throw new VfsErrnoError(Errno.EPERM, "File is sealed against growing")
  }
}

function mappedBlockCount(node: TmpfsSharedNode): bigint {
  const mapping = node.activeMapping
  if (!mapping) return 0n
  const limit = BigInt(mapping.length)
  const live = node.size < limit ? node.size : limit
  return (live + 511n) / 512n
}

export function readNodeBytesWithMapping(
  node: TmpfsSharedNode,
  offset: bigint,
  into: Uint8Array,
  toRead: number,
): void {
  const mapping = node.activeMapping
  if (!mapping) {
    readSparsePages(node.pages, offset, into, toRead)
    return
  }
  const mappedLen = BigInt(mapping.length)
  let copied = 0
  if (offset < mappedLen) {
    const availMapped = mappedLen - offset
    copied = availMapped < BigInt(toRead) ? Number(availMapped) : toRead
    mapping.readBytes(Number(offset), into, copied)
  }
  if (copied < toRead) {
    readSparsePages(node.pages, offset + BigInt(copied), into.subarray(copied), toRead - copied)
  }
}

export function writeNodeBytesWithMapping(
  node: TmpfsSharedNode,
  budget: TmpfsBudget,
  startOffset: bigint,
  endOffset: bigint,
  bytes: Uint8Array,
  writeSparse: (pages: Map<number, CowPage>, offset: bigint, src: Uint8Array) => void,
): void {
  const mapping = node.activeMapping
  if (!mapping) {
    reserveSparsePages(node.pages, budget, startOffset, endOffset)
    writeSparse(node.pages, startOffset, bytes)
    return
  }
  const mappedLen = BigInt(mapping.length)
  const tailStart = startOffset > mappedLen ? startOffset : mappedLen
  if (endOffset > mappedLen) reserveSparsePages(node.pages, budget, tailStart, endOffset)
  if (startOffset < mappedLen) {
    const mappedEnd = endOffset < mappedLen ? endOffset : mappedLen
    mapping.writeBytes(Number(startOffset), bytes.subarray(0, Number(mappedEnd - startOffset)))
  }
  if (endOffset > mappedLen) {
    writeSparse(node.pages, tailStart, bytes.subarray(Number(tailStart - startOffset)))
  }
}

export function zeroShrunkMappedRange(node: TmpfsSharedNode, nextSize: bigint): void {
  const mapping = node.activeMapping
  if (!mapping) return
  const mappedEnd = BigInt(mapping.length)
  if (nextSize >= mappedEnd) return
  const oldEnd = node.size < mappedEnd ? node.size : mappedEnd
  if (oldEnd <= nextSize) return
  mapping.zeroRange(Number(nextSize), Number(oldEnd - nextSize))
}

export function copyPagesRangeToMapping(
  node: TmpfsSharedNode,
  startOffset: bigint,
  length: number,
  writeDest: (destOffset: number, src: Uint8Array) => void,
): void {
  if (length <= 0) return
  const scratch = new Uint8Array(Math.min(BLOCK_SIZE, length))
  let done = 0
  while (done < length) {
    const chunk = Math.min(scratch.byteLength, length - done)
    const slice = chunk === scratch.byteLength ? scratch : scratch.subarray(0, chunk)
    readSparsePages(node.pages, startOffset + BigInt(done), slice, chunk)
    writeDest(done, slice)
    done += chunk
  }
}

export function dropNodeMappedPages(
  node: TmpfsSharedNode,
  mappedLen: number,
  releaseCowPage: (cow: CowPage) => void,
): void {
  const limitPage = Math.floor(mappedLen / BLOCK_SIZE)
  for (const [pageIdx, cow] of Array.from(node.pages.entries())) {
    if (pageIdx >= limitPage) continue
    node.pages.delete(pageIdx)
    releaseCowPage(cow)
  }
}

export function copyInNodeFromMapping(
  node: TmpfsSharedNode,
  budget: TmpfsBudget,
  liveLen: number,
  readSrc: (offset: number, into: Uint8Array, length: number) => void,
  preReservedBytes: number,
  releaseCowPage: (cow: CowPage) => void,
): void {
  const pageCount = liveLen === 0 ? 0 : Math.ceil(liveLen / BLOCK_SIZE)
  let consumed = 0
  const scratch = new Uint8Array(BLOCK_SIZE)
  try {
    for (let p = 0; p < pageCount; p++) {
      consumed += copyInSinglePage(node, p, liveLen, scratch, readSrc, releaseCowPage)
    }
  } finally {
    const leftover = preReservedBytes - consumed
    if (leftover > 0) budget.release(leftover)
    else if (leftover < 0) budget.reserve(-leftover)
  }
}

function copyInSinglePage(
  node: TmpfsSharedNode,
  pageIndex: number,
  liveLen: number,
  scratch: Uint8Array,
  readSrc: (offset: number, into: Uint8Array, length: number) => void,
  releaseCowPage: (cow: CowPage) => void,
): number {
  const byteOffset = pageIndex * BLOCK_SIZE
  const chunkLen = Math.min(BLOCK_SIZE, liveLen - byteOffset)
  scratch.fill(0)
  readSrc(byteOffset, scratch, chunkLen)
  const existing = node.pages.get(pageIndex)
  if (existing) {
    node.pages.delete(pageIndex)
    releaseCowPage(existing)
  }
  if (isAllZero(scratch, chunkLen)) return 0
  node.pages.set(pageIndex, { bytes: new Uint8Array(scratch), refs: 1 })
  return BLOCK_SIZE
}

function reserveSparsePages(
  pages: Map<number, CowPage>,
  budget: TmpfsBudget,
  startOffset: bigint,
  endOffset: bigint,
): void {
  const firstPage = Number(startOffset / BLOCK_SIZE_BIG)
  const lastPage = Number((endOffset - 1n) / BLOCK_SIZE_BIG)
  let pagesNeeded = 0
  for (let p = firstPage; p <= lastPage; p++) {
    const existing = pages.get(p)
    if (!existing || existing.refs > 1) pagesNeeded++
  }
  if (pagesNeeded > 0) budget.reserve(pagesNeeded * BLOCK_SIZE)
}

export function writeSparsePages(
  pages: Map<number, CowPage>,
  offset: bigint,
  src: Uint8Array,
  releaseCowPage: (cow: CowPage) => void,
): void {
  let readPos = 0
  let pos = offset
  while (readPos < src.byteLength) {
    const pageIdx = Number(pos / BLOCK_SIZE_BIG)
    const pageOff = Number(pos % BLOCK_SIZE_BIG)
    const chunk = Math.min(src.byteLength - readPos, BLOCK_SIZE - pageOff)
    const target = makeWritableCowPage(pages, pageIdx, pages.get(pageIdx), releaseCowPage)
    target.bytes.set(src.subarray(readPos, readPos + chunk), pageOff)
    readPos += chunk
    pos += BigInt(chunk)
  }
}

export function makeWritableCowPage(
  pages: Map<number, CowPage>,
  pageIdx: number,
  existing: CowPage | undefined,
  releaseCowPage: (cow: CowPage) => void,
): CowPage {
  if (!existing) {
    const fresh: CowPage = { bytes: new Uint8Array(BLOCK_SIZE), refs: 1 }
    pages.set(pageIdx, fresh)
    return fresh
  }
  if (existing.refs === 1) return existing
  const copy: CowPage = { bytes: new Uint8Array(existing.bytes), refs: 1 }
  pages.set(pageIdx, copy)
  releaseCowPage(existing)
  return copy
}

export function shrinkNodeSparsePages(
  pages: Map<number, CowPage>,
  budget: TmpfsBudget,
  nextSize: bigint,
  releaseCowPage: (cow: CowPage) => void,
): void {
  const keepPages = nextSize === 0n ? 0 : Number((nextSize - 1n) / BLOCK_SIZE_BIG) + 1
  const tailOffset = Number(nextSize % BLOCK_SIZE_BIG)
  const lastPageCow = tailOffset > 0 ? pages.get(keepPages - 1) : undefined
  if (lastPageCow && lastPageCow.refs > 1) budget.reserve(BLOCK_SIZE)
  for (const [pageIdx, cow] of Array.from(pages.entries())) {
    if (pageIdx < keepPages) continue
    pages.delete(pageIdx)
    releaseCowPage(cow)
  }
  if (tailOffset > 0 && lastPageCow) {
    makeWritableCowPage(pages, keepPages - 1, lastPageCow, releaseCowPage).bytes.fill(0, tailOffset)
  }
}

export function buildFreshCowPages(
  bytes: Uint8Array,
  budget: TmpfsBudget,
  releaseCowPage: (cow: CowPage) => void,
): Map<number, CowPage> {
  const pages = new Map<number, CowPage>()
  const totalPages = Math.ceil(bytes.byteLength / BLOCK_SIZE)
  try {
    for (let p = 0; p < totalPages; p++) {
      budget.reserve(BLOCK_SIZE)
      const pageBytes = new Uint8Array(BLOCK_SIZE)
      const start = p * BLOCK_SIZE
      pageBytes.set(bytes.subarray(start, Math.min(bytes.byteLength, start + BLOCK_SIZE)), 0)
      pages.set(p, { bytes: pageBytes, refs: 1 })
    }
    return pages
  } catch (err) {
    for (const cow of pages.values()) releaseCowPage(cow)
    throw err
  }
}

export function releaseTmpfsNodeStorage(
  node: {
    readonly pages: Map<number, CowPage>
    readonly symlinkTarget: Uint8Array | undefined
    readonly memfdName: Uint8Array | undefined
    readonly entries: Map<string, { readonly name: Uint8Array }>
    readonly sortedEntries: unknown[]
  },
  budget: TmpfsBudget,
  inodeOverhead: number,
  entryOverhead: number,
  releaseCowPage: (cow: CowPage) => void,
): void {
  for (const cow of node.pages.values()) releaseCowPage(cow)
  node.pages.clear()
  const linkBytes = node.symlinkTarget ? node.symlinkTarget.byteLength : 0
  const memfdNameBytes = node.memfdName ? node.memfdName.byteLength : 0
  let entryBytes = 0
  for (const entry of node.entries.values()) entryBytes += entryOverhead + entry.name.byteLength
  node.entries.clear()
  node.sortedEntries.length = 0
  budget.release(inodeOverhead + linkBytes + memfdNameBytes + entryBytes)
}

export function createFreshTmpInodeFields(params: {
  readonly ino: InodeId
  readonly volumeId: string
  readonly incarnationPrefix: string
  readonly kind: NodeKind
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly now: bigint
  readonly sealable: boolean
  readonly fileSeals: number
  readonly memfdName: Uint8Array | undefined
}) {
  return {
    ino: params.ino,
    kind: params.kind,
    fileIdentity: `${params.volumeId}:${params.incarnationPrefix}:${params.ino.toString(16)}`,
    mode: params.mode & 0o7777,
    uid: params.uid,
    gid: params.gid,
    nlink: params.kind === NodeKinds.DIRECTORY ? 1n : 0n,
    size: 0n,
    atimeNs: params.now,
    mtimeNs: params.now,
    ctimeNs: params.now,
    contentSeq: 1n,
    metadataSeq: 1n,
    dirRevision: 1n,
    inodeSealed: false,
    treeSealed: false,
    sealable: params.sealable,
    fileSeals: params.fileSeals,
    memfdName: params.memfdName,
    activeMapping: undefined,
    openRefs: 0,
    revisionRefs: 0,
    pages: new Map<number, CowPage>(),
    sharedRevisionPages: undefined,
    entries: new Map(),
    sortedEntries: [],
    sharedSnapshot: undefined,
    dirParent: undefined,
    parentLinks: new Map(),
    symlinkTarget: undefined,
  }
}

export function buildTmpInodeRecord(
  node: TmpfsSharedNode & {
    readonly ino: InodeId
    readonly kind: NodeKind
    readonly mode: number
    readonly uid: number
    readonly gid: number
    readonly nlink: bigint
    readonly atimeNs: bigint
    readonly mtimeNs: bigint
    readonly ctimeNs: bigint
    readonly pendingDigest?: string
    readonly fileIdentity: string
    readonly contentSeq: bigint
    readonly metadataSeq: bigint
    readonly dirRevision: bigint
    readonly inodeSealed: boolean
    readonly treeSealed: boolean
  },
  devId: bigint,
  incarnationPrefix: string,
): InodeRecord {
  return {
    ino: node.ino,
    dev: devId,
    kind: node.kind,
    mode: node.mode,
    uid: node.uid,
    gid: node.gid,
    nlink: node.nlink,
    size: node.size,
    ...(node.pendingDigest ? { pendingDigest: node.pendingDigest } : {}),
    blocks: node.pendingDigest
      ? pendingBlocks(node.size)
      : BigInt(node.pages.size * (BLOCK_SIZE / 512)) + mappedBlockCount(node),
    atimeNs: node.atimeNs,
    mtimeNs: node.mtimeNs,
    ctimeNs: node.ctimeNs,
    fileIdentity: node.fileIdentity,
    contentVersion: `${incarnationPrefix}:c:${node.contentSeq.toString(16)}`,
    metadataVersion: `${incarnationPrefix}:m:${node.metadataSeq.toString(16)}`,
    dirRevision: node.dirRevision,
    inodeSealed: node.inodeSealed,
    treeSealed: node.treeSealed,
  }
}

export function assertTmpfsPublishPreconditions(
  existing: { readonly inode: { readonly size: bigint; readonly nlink: bigint } } | undefined,
  options: {
    readonly exclusive?: boolean
    readonly expectEntry?: EntryVersion
    readonly ifSize?: bigint
    readonly ifSingleLink?: boolean
  },
  assertFullEntryVersion: (expected: EntryVersion) => void,
): void {
  if (options.exclusive && existing) {
    throw new VfsErrnoError(Errno.EEXIST, "Target already exists (exclusive: true)")
  }
  if (options.expectEntry) assertFullEntryVersion(options.expectEntry)
  if (options.ifSize !== undefined && (!existing || existing.inode.size !== options.ifSize)) {
    throw new VfsErrnoError(Errno.EAGAIN, "Target file size mismatch (ifSize)")
  }
  if (options.ifSingleLink && existing && existing.inode.nlink > 1n) {
    throw new VfsErrnoError(Errno.EAGAIN, "Target has multiple hardlinks (ifSingleLink)")
  }
}

export function bumpTmpfsDirectoryMeta(
  dir: {
    dirRevision: bigint
    metadataSeq: bigint
    mtimeNs: bigint
    ctimeNs: bigint
    sharedSnapshot: { readonly refs: number; chargedBytes: number } | undefined
  },
  budget: TmpfsBudget,
  now: bigint,
): void {
  dir.dirRevision++
  dir.metadataSeq++
  dir.mtimeNs = now
  dir.ctimeNs = now
  if (!dir.sharedSnapshot) return
  if (dir.sharedSnapshot.refs === 0 && dir.sharedSnapshot.chargedBytes > 0) {
    budget.release(dir.sharedSnapshot.chargedBytes)
    dir.sharedSnapshot.chargedBytes = 0
  }
  dir.sharedSnapshot = undefined
}

export function applyTmpfsSetTimes(
  node: { atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; metadataSeq: bigint },
  atimeNs: bigint | undefined,
  mtimeNs: bigint | undefined,
  now: bigint,
): void {
  if (atimeNs !== undefined) node.atimeNs = atimeNs
  if (mtimeNs !== undefined) node.mtimeNs = mtimeNs
  node.ctimeNs = now
  node.metadataSeq++
}

export function applyTmpfsChmod(
  node: {
    mode: number
    ctimeNs: bigint
    contentSeq: bigint
    metadataSeq: bigint
  },
  mode: number,
  expectMetadata: string | undefined,
  expectContent: string | undefined,
  incarnationPrefix: string,
  now: bigint,
): void {
  if (
    expectMetadata &&
    `${incarnationPrefix}:m:${node.metadataSeq.toString(16)}` !== expectMetadata
  ) {
    throw new VfsErrnoError(Errno.ESTALE, "Metadata version mismatch")
  }
  if (expectContent && `${incarnationPrefix}:c:${node.contentSeq.toString(16)}` !== expectContent) {
    throw new VfsErrnoError(Errno.ESTALE, "Content version mismatch")
  }
  node.mode = mode & 0o7777
  node.ctimeNs = now
  node.metadataSeq++
}

export interface CloneableTmpNode {
  readonly ino: InodeId
  readonly kind: NodeKind
  readonly mode: number
  readonly uid: number
  readonly gid: number
  size: bigint
  pages: Map<number, CowPage>
  symlinkTarget: Uint8Array | undefined
  inodeSealed: boolean
  treeSealed: boolean
  readonly sortedEntries: readonly { readonly name: Uint8Array; readonly inode: CloneableTmpNode }[]
}

export interface CloneSealedHost<TNode extends CloneableTmpNode> {
  readonly budget: TmpfsBudget
  readonly inodeOverheadBytes: number
  readonly entryOverheadBytes: number
  readonly requireSourceDir: (ino: InodeId) => TNode
  readonly createInode: (kind: NodeKind, mode: number, uid: number, gid: number) => TNode
  readonly attachEntry: (parent: TNode, key: string, name: Uint8Array, child: TNode) => void
  readonly resolveExternal: (targetIno: InodeId, fileIdentity: string) => TNode
  readonly releaseCowPage: (cow: CowPage) => void
}

export function cloneSealedSubtree<TNode extends CloneableTmpNode>(
  host: CloneSealedHost<TNode>,
  srcDirIno: InodeId,
  allocated: TNode[],
  clonedBySrcIno: Map<InodeId, TNode>,
  externalLinks?: ReadonlyMap<
    InodeId,
    { readonly targetIno: InodeId; readonly fileIdentity: string }
  >,
  attachedExternal?: { readonly parent: TNode; readonly key: string; readonly target: TNode }[],
): TNode {
  const srcDir = host.requireSourceDir(srcDirIno)
  host.budget.reserve(host.inodeOverheadBytes)
  const dstDir = host.createInode(NodeKinds.DIRECTORY, srcDir.mode, srcDir.uid, srcDir.gid)
  dstDir.inodeSealed = true
  dstDir.treeSealed = true
  allocated.push(dstDir)
  for (const entry of srcDir.sortedEntries) {
    const childCopy = cloneSealedNode(
      host,
      entry.inode as TNode,
      allocated,
      clonedBySrcIno,
      externalLinks,
      attachedExternal,
    )
    const nameCopy = new Uint8Array(entry.name)
    const key = bytesToKey(nameCopy)
    host.budget.reserve(host.entryOverheadBytes + nameCopy.byteLength)
    host.attachEntry(dstDir, key, nameCopy, childCopy)
    if (externalLinks?.has(entry.inode.ino)) {
      attachedExternal?.push({ parent: dstDir, key, target: childCopy })
    }
  }
  return dstDir
}

function cloneSealedNode<TNode extends CloneableTmpNode>(
  host: CloneSealedHost<TNode>,
  srcNode: TNode,
  allocated: TNode[],
  clonedBySrcIno: Map<InodeId, TNode>,
  externalLinks?: ReadonlyMap<
    InodeId,
    { readonly targetIno: InodeId; readonly fileIdentity: string }
  >,
  attachedExternal?: { readonly parent: TNode; readonly key: string; readonly target: TNode }[],
): TNode {
  if (srcNode.kind === NodeKinds.DIRECTORY) {
    return cloneSealedSubtree(
      host,
      srcNode.ino,
      allocated,
      clonedBySrcIno,
      externalLinks,
      attachedExternal,
    )
  }
  const existing = clonedBySrcIno.get(srcNode.ino)
  if (existing) return existing
  const ext = externalLinks?.get(srcNode.ino)
  if (ext) {
    const target = host.resolveExternal(ext.targetIno, ext.fileIdentity)
    clonedBySrcIno.set(srcNode.ino, target)
    return target
  }
  if (srcNode.kind === NodeKinds.SYMLINK) {
    const targetCopy = new Uint8Array(srcNode.symlinkTarget ?? new Uint8Array(0))
    host.budget.reserve(host.inodeOverheadBytes + targetCopy.byteLength)
    const dst = host.createInode(NodeKinds.SYMLINK, srcNode.mode, srcNode.uid, srcNode.gid)
    dst.symlinkTarget = targetCopy
    dst.size = BigInt(targetCopy.byteLength)
    dst.inodeSealed = true
    allocated.push(dst)
    clonedBySrcIno.set(srcNode.ino, dst)
    return dst
  }
  host.budget.reserve(host.inodeOverheadBytes)
  const dst = host.createInode(srcNode.kind, srcNode.mode, srcNode.uid, srcNode.gid)
  allocated.push(dst)
  if (srcNode.kind === NodeKinds.FILE) {
    dst.pages = cloneSparseFilePages(srcNode.pages, host.budget, host.releaseCowPage)
    dst.size = srcNode.size
  }
  dst.inodeSealed = true
  clonedBySrcIno.set(srcNode.ino, dst)
  return dst
}

function cloneSparseFilePages(
  sourcePages: ReadonlyMap<number, CowPage>,
  budget: TmpfsBudget,
  releaseCowPage: (cow: CowPage) => void,
): Map<number, CowPage> {
  const pages = new Map<number, CowPage>()
  try {
    for (const [pageIdx, cow] of sourcePages) {
      budget.reserve(BLOCK_SIZE)
      pages.set(pageIdx, { bytes: new Uint8Array(cow.bytes), refs: 1 })
    }
  } catch (err) {
    for (const cow of pages.values()) releaseCowPage(cow)
    throw err
  }
  return pages
}

function isAllZero(bytes: Uint8Array, length: number): boolean {
  for (let i = 0; i < length; i++) {
    if (bytes[i] !== 0) return false
  }
  return true
}
