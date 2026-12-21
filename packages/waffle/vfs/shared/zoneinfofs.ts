import { bootEpochNs } from "../../core/control/boot-clock.js"
import { NodeKinds } from "../../core/node-kinds.js"
import {
  TZDATA_VERSION,
  ZoneEntryKind,
  createTzBlobStore,
  listZoneDirectory,
  type TzBlobStore,
  type ZoneDirectoryEntry,
  type ZoneEntry,
} from "../../core/tz/index.js"
import { RetainedDirCursorTable, bytesToKey, copyBytesFrom } from "../bytes.js"
import { allocateDeviceId } from "../device-ids.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { FsMagic, pseudoFilesystem, type FilesystemUsage } from "../kernel/statfs.js"
import {
  BLOCK_SIZE,
  DriverKind,
  type AppliedMutation,
  type CallerContext,
  type ContentRoot,
  type DirectoryCursor,
  type DirectoryEntry,
  type DirectoryPage,
  type FilesystemDriver,
  type InodeId,
  type InodeRecord,
  type LookupResult,
  type MountFlags,
  type ParentLink,
  type PreparedMutation,
  type ReadlinkResult,
  type SyncResult,
  type VolumeId,
} from "../types.js"

const utf8Encoder = new TextEncoder()

const INO_ROOT = 1n
const ROOT_UID = 0
const ROOT_GID = 0
const DIR_MODE = 0o555
const FILE_MODE = 0o444
const BLOCK_UNIT_BYTES = 512n
const BLOCK_ROUND_MASK = 511n
const BLOCK_SIZE_BIG = BigInt(BLOCK_SIZE)
const ROOT_PATH_KEY = ""

/** Mount flags enforced for every `/usr/share/zoneinfo` mount (`ST_RDONLY | ST_NODEV | ST_NOEXEC`). */
export const ZONEINFOFS_MOUNT_FLAGS: MountFlags = Object.freeze({
  readOnly: true,
  noexec: true,
  nodev: true,
})

const ZONEINFOFS_USAGE: FilesystemUsage = Object.freeze(pseudoFilesystem(FsMagic.EROFS))

interface ZoneDirNode {
  readonly kind: typeof NodeKinds.DIRECTORY
  readonly ino: InodeId
  readonly parentIno: InodeId | undefined
  readonly nameBytes: Uint8Array
  readonly nlink: bigint
  readonly entries: readonly DirectoryEntry[]
  readonly childrenByKey: ReadonlyMap<string, ZoneTreeNode>
  readonly versionTag: string
}

interface ZoneFileNode {
  readonly kind: typeof NodeKinds.FILE
  readonly ino: InodeId
  readonly parentIno: InodeId
  readonly nameBytes: Uint8Array
  readonly entry: ZoneEntry
  readonly versionTag: string
}

type ZoneTreeNode = ZoneDirNode | ZoneFileNode

interface ZoneTree {
  readonly nodesByIno: ReadonlyMap<InodeId, ZoneTreeNode>
  readonly dirsByIno: ReadonlyMap<InodeId, ZoneDirNode>
  readonly filesByIno: ReadonlyMap<InodeId, ZoneFileNode>
}

let cachedZoneTree: ZoneTree | undefined

interface TreeBuildState {
  nextIno: bigint
  readonly nodesByIno: Map<InodeId, ZoneTreeNode>
  readonly dirsByIno: Map<InodeId, ZoneDirNode>
  readonly filesByIno: Map<InodeId, ZoneFileNode>
}

function buildDirectoryNode(
  state: TreeBuildState,
  ino: InodeId,
  dirPath: string,
  parentIno: InodeId | undefined,
  nameBytes: Uint8Array,
): ZoneDirNode {
  const listed = listZoneDirectory(dirPath) ?? []
  const dirEntries: DirectoryEntry[] = []
  const childrenByKey = new Map<string, ZoneTreeNode>()
  let subdirCount = 0n

  for (const item of listed) {
    const child = buildChildNode(state, ino, item)
    if (child.kind === NodeKinds.DIRECTORY) subdirCount += 1n
    childrenByKey.set(bytesToKey(child.nameBytes), child)
    dirEntries.push({ name: child.nameBytes, ino: child.ino, kind: child.kind })
  }

  const dirNode: ZoneDirNode = {
    kind: NodeKinds.DIRECTORY,
    ino,
    parentIno,
    nameBytes,
    nlink: 2n + subdirCount,
    entries: dirEntries,
    childrenByKey,
    versionTag: `zoneinfo:d:${TZDATA_VERSION}:${ino.toString(16)}`,
  }
  state.nodesByIno.set(ino, dirNode)
  state.dirsByIno.set(ino, dirNode)
  return dirNode
}

function buildChildNode(
  state: TreeBuildState,
  parentIno: InodeId,
  item: ZoneDirectoryEntry,
): ZoneTreeNode {
  const childIno = state.nextIno++
  const nameBytes = utf8Encoder.encode(item.name)
  if (item.kind === ZoneEntryKind.DIRECTORY) {
    return buildDirectoryNode(state, childIno, item.path, parentIno, nameBytes)
  }
  const fileNode: ZoneFileNode = {
    kind: NodeKinds.FILE,
    ino: childIno,
    parentIno,
    nameBytes,
    entry: item.entry,
    versionTag: `zoneinfo:f:${TZDATA_VERSION}:${childIno.toString(16)}`,
  }
  state.nodesByIno.set(childIno, fileNode)
  state.filesByIno.set(childIno, fileNode)
  return fileNode
}

function getZoneTree(): ZoneTree {
  if (cachedZoneTree !== undefined) return cachedZoneTree
  const state: TreeBuildState = {
    nextIno: INO_ROOT + 1n,
    nodesByIno: new Map(),
    dirsByIno: new Map(),
    filesByIno: new Map(),
  }
  buildDirectoryNode(state, INO_ROOT, ROOT_PATH_KEY, undefined, new Uint8Array(0))
  cachedZoneTree = {
    nodesByIno: state.nodesByIno,
    dirsByIno: state.dirsByIno,
    filesByIno: state.filesByIno,
  }
  return cachedZoneTree
}

let nextZoneinfoId = 1

export interface ZoneinfoDriverOptions {
  readonly volumeId?: VolumeId
  readonly devId?: bigint
  readonly bootTimeNs?: bigint
  /** Optional blob store seam for tests verifying lazy loading, coalescing, and retry. */
  readonly blobStore?: TzBlobStore
  /** Optional lifecycle callback invoked once when `release()` finishes. */
  readonly onRelease?: () => void
}

/**
 * Strictly read-only virtual `/usr/share/zoneinfo` filesystem backed by `core/tz/`.
 * Cold boot, `lookup`, `stat`/`lstat`, `readdir`, and `access` use only the synchronous startup
 * ID index (0 B of `core/tz/blobs.ts` loaded). The deduplicated slim TZif archive loads lazily
 * on the first zone file read.
 */
export class ZoneinfoDriver implements FilesystemDriver {
  readonly kind = DriverKind.ZONEINFOFS
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId = INO_ROOT
  readonly readOnlyDriver = ZONEINFOFS_MOUNT_FLAGS.readOnly
  readonly bootTimeNs: bigint

  private readonly tree: ZoneTree
  private readonly dirCursors = new RetainedDirCursorTable()
  private readonly onRelease: (() => void) | undefined
  private blobStore: TzBlobStore | undefined
  private released = false

  constructor(options: ZoneinfoDriverOptions = {}) {
    const seq = nextZoneinfoId++
    this.volumeId = options.volumeId ?? `zoneinfofs-${seq}`
    this.devId = options.devId ?? allocateDeviceId()
    this.bootTimeNs = options.bootTimeNs ?? bootEpochNs()
    if (this.bootTimeNs <= 0n) throw new RangeError("zoneinfofs boot timestamp must be positive")
    this.tree = getZoneTree()
    this.blobStore = options.blobStore ?? createTzBlobStore()
    this.onRelease = options.onRelease
  }

  /** Reports whether this driver's lazy TZif blob payload has already been loaded. */
  isBlobsLoaded(): boolean {
    return this.blobStore?.isLoaded() ?? false
  }

  async lookup(
    _context: CallerContext,
    directory: InodeId,
    entryName: Uint8Array,
  ): Promise<LookupResult | undefined> {
    const dir = this.requireDirectory(directory)
    const child = dir.childrenByKey.get(bytesToKey(entryName))
    if (child === undefined) return undefined
    return { inode: this.makeRecord(child), entryVersion: child.versionTag }
  }

  async getattr(_context: CallerContext, inode: InodeId): Promise<InodeRecord> {
    const node = this.tree.nodesByIno.get(inode)
    if (node === undefined) throw new VfsErrnoError(Errno.ENOENT, "Unknown zoneinfo inode")
    return this.makeRecord(node)
  }

  async readlink(_context: CallerContext, inode: InodeId): Promise<ReadlinkResult> {
    if (!this.tree.nodesByIno.has(inode)) {
      throw new VfsErrnoError(Errno.ENOENT, "Unknown zoneinfo inode")
    }
    throw new VfsErrnoError(Errno.EINVAL, "Not a symlink")
  }

  async readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]> {
    const file = this.requireFile(revision.inode)
    if (pageCount <= 0) return []
    const bytes = await this.loadFileBytes(file)
    const pages: Uint8Array[] = []
    for (let i = 0; i < pageCount; i += 1) {
      const offset = Number((startPage + BigInt(i)) * BLOCK_SIZE_BIG)
      if (offset >= bytes.byteLength) break
      const end = Math.min(offset + BLOCK_SIZE, bytes.byteLength)
      pages.push(bytes.subarray(offset, end))
    }
    return pages
  }

  async readRange(
    _context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number> {
    const file = this.requireFile(inode)
    if (into.byteLength === 0) return 0
    if (offset < 0n || offset >= BigInt(file.entry.byteLength)) return 0
    const bytes = await this.loadFileBytes(file)
    return copyBytesFrom(bytes, offset, into)
  }

  async readDirectory(
    _context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage> {
    const dir = this.requireDirectory(inode)
    return this.dirCursors.readPage(inode, cursor, limit, () => ({ entries: dir.entries }))
  }

  closeDirectoryCursor(cursor: DirectoryCursor): void {
    this.dirCursors.close(cursor)
  }

  async apply(_context: CallerContext, _transaction: PreparedMutation): Promise<AppliedMutation> {
    throw new VfsErrnoError(Errno.EROFS, "zoneinfofs is read-only")
  }

  async sync(throughMutation: bigint): Promise<SyncResult> {
    return { kind: "volatile", throughMutation }
  }

  async captureRevision(_context: CallerContext, inode: InodeId): Promise<ContentRoot> {
    const file = this.requireFile(inode)
    const record = this.makeRecord(file)
    return {
      inode: record.ino,
      fileIdentity: record.fileIdentity,
      contentVersion: record.contentVersion,
      metadataVersion: record.metadataVersion,
      size: record.size,
      revisionToken: 1n,
      reusable: true,
    }
  }

  releaseRevision(): void {}
  retainOpen(): void {}
  releaseOpen(): void {}

  async getDirectoryParent(inode: InodeId): Promise<ParentLink | undefined> {
    const dir = this.tree.dirsByIno.get(inode)
    if (dir === undefined || dir.parentIno === undefined) return undefined
    return { parent: dir.parentIno, name: new Uint8Array(dir.nameBytes) }
  }

  async getParentLinks(inode: InodeId): Promise<{
    readonly links: readonly ParentLink[]
    readonly truncated: boolean
  }> {
    const node = this.tree.nodesByIno.get(inode)
    if (node === undefined || node.parentIno === undefined) {
      return { links: [], truncated: false }
    }
    return {
      links: [{ parent: node.parentIno, name: new Uint8Array(node.nameBytes) }],
      truncated: false,
    }
  }

  async statfs(inode: InodeId): Promise<FilesystemUsage> {
    if (!this.tree.nodesByIno.has(inode)) {
      throw new VfsErrnoError(Errno.ENOENT, "Unknown zoneinfo inode")
    }
    return ZONEINFOFS_USAGE
  }

  async release(): Promise<void> {
    if (this.released) return
    this.released = true
    this.dirCursors.clear()
    this.blobStore = undefined
    this.onRelease?.()
  }

  private requireDirectory(inode: InodeId): ZoneDirNode {
    const dir = this.tree.dirsByIno.get(inode)
    if (dir !== undefined) return dir
    if (this.tree.filesByIno.has(inode)) {
      throw new VfsErrnoError(Errno.ENOTDIR, "Not a directory")
    }
    throw new VfsErrnoError(Errno.ENOENT, "Unknown zoneinfo inode")
  }

  private requireFile(inode: InodeId): ZoneFileNode {
    const file = this.tree.filesByIno.get(inode)
    if (file !== undefined) return file
    if (this.tree.dirsByIno.has(inode)) {
      throw new VfsErrnoError(Errno.EISDIR, "Is a directory")
    }
    throw new VfsErrnoError(Errno.ENOENT, "Unknown zoneinfo inode")
  }

  private async loadFileBytes(file: ZoneFileNode): Promise<Uint8Array> {
    const store = this.blobStore
    if (store === undefined) {
      throw new VfsErrnoError(Errno.EIO, "zoneinfofs driver has been released")
    }
    try {
      return await store.readEntry(file.entry)
    } catch {
      throw new VfsErrnoError(Errno.EIO, `Failed to load TZif payload for ${file.entry.id}`)
    }
  }

  private makeRecord(node: ZoneTreeNode): InodeRecord {
    const isDir = node.kind === NodeKinds.DIRECTORY
    const size = isDir ? 0n : BigInt(node.entry.byteLength)
    const blocks = isDir ? 0n : (size + BLOCK_ROUND_MASK) / BLOCK_UNIT_BYTES
    const hexIno = node.ino.toString(16)
    return {
      ino: node.ino,
      dev: this.devId,
      kind: node.kind,
      mode: isDir ? DIR_MODE : FILE_MODE,
      uid: ROOT_UID,
      gid: ROOT_GID,
      nlink: isDir ? node.nlink : 1n,
      size,
      blocks,
      atimeNs: this.bootTimeNs,
      mtimeNs: this.bootTimeNs,
      ctimeNs: this.bootTimeNs,
      fileIdentity: `${this.volumeId}:${hexIno}:1`,
      contentVersion: `zoneinfo:c:${TZDATA_VERSION}:${hexIno}`,
      metadataVersion: `zoneinfo:m:${TZDATA_VERSION}:${hexIno}`,
      dirRevision: 1n,
      inodeSealed: true,
      treeSealed: true,
      readOnly: true,
    }
  }
}
