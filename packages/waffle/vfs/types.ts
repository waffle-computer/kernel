import { objectFreeze } from "../proc/intrinsics/core.js"
import type { CommitReceipt, NodeKind } from "../kernel/page/types/rooted.js"
import type { FilesystemUsage } from "./kernel/statfs.js"
export type InodeId = bigint
export type VolumeId = string
export type FileIdentity = string
/** @public A package entry exports it because public signatures name it. */
export type ContentVersion = string
/** @public A package entry exports it because public signatures name it. */
export type MetadataVersion = string
/** @public A package entry exports it because public signatures name it. */
export type NamespaceVersion = string

export const NAME_MAX = 255
export const PATH_MAX = 4096
export const BLOCK_SIZE = 4096

export interface InodeVersion {
  readonly file: FileIdentity
  readonly content: ContentVersion
  readonly metadata: MetadataVersion
}

export interface EntryVersion extends InodeVersion {
  readonly entry: NamespaceVersion
}

export interface PendingOptions {
  readonly mode: number
  readonly size: bigint
  readonly sha256: string
}

export interface DirectoryEntry {
  readonly name: Uint8Array
  readonly ino: InodeId
  readonly kind: NodeKind
}

export interface DirectoryCursor {
  readonly handleId?: number
  readonly afterName?: Uint8Array
}

export interface DirectoryPage {
  readonly entries: readonly DirectoryEntry[]
  readonly nextCursor: DirectoryCursor | undefined
  readonly done: boolean
}

export interface VolatileBarrier {
  readonly kind: "volatile"
  readonly throughMutation: bigint
}

export type SyncResult = CommitReceipt | VolatileBarrier

export interface CallerContext {
  /**
   * The caller's filesystem context key, never a process id. The owner task a context runs
   * for lives on its kernel record (`taskPid`), for `/proc` and POSIX lock ownership only.
   */
  readonly contextKey: number
  readonly uid: number
  readonly gid: number
  readonly umask: number
  readonly groups?: readonly number[]
  readonly signal?: AbortSignal
}

export const ROOT_CALLER: CallerContext = Object.freeze({
  contextKey: 1,
  uid: 0,
  gid: 0,
  umask: 0o022,
})

export interface LockConflict {
  readonly type: "shared" | "exclusive"
  readonly pid: number
  readonly start: bigint
  readonly length: bigint
}

export interface ContentRoot {
  readonly inode: InodeId
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
  readonly metadataVersion: MetadataVersion
  readonly size: bigint
  readonly revisionToken: bigint
  /** Optional driver-persisted SHA-256 hex digest verified for this exact `contentVersion`. */
  readonly verifiedDigest?: string
  /**
   * `false` when `fileIdentity` and `contentVersion` do not prove this revision's bytes, so a
   * result keyed on them must not be reused for another capture. Absent means `true`.
   */
  readonly reusable?: boolean
}

/** How a new open file description may use its inode, fixed at the open. */
export interface DescriptionAccess {
  readonly read: boolean
  readonly write: boolean
  /** `O_APPEND` at the open; `fcntl(F_SETFL)` can change the description's flag later. */
  readonly append: boolean
}

export interface ParentLink {
  readonly parent: InodeId
  readonly name: Uint8Array
}

export interface InodeRecord {
  readonly pendingDigest?: string
  readonly ino: InodeId
  readonly dev: bigint
  readonly kind: NodeKind
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly nlink: bigint
  readonly size: bigint
  readonly blocks: bigint
  readonly atimeNs: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
  readonly metadataVersion: MetadataVersion
  readonly dirRevision: bigint
  readonly inodeSealed: boolean
  readonly treeSealed: boolean
  /** Refuse write access even for root, independently of the mount and permission bits. */
  readonly readOnly?: boolean
  readonly magicLink?: boolean
  readonly deviceId?: string
  /** A character device's number in musl's `dev_t` layout; absent for every other inode. */
  readonly rdev?: bigint
  /** Internal virtual-node identity tag, never copied into public `InodeStat`/`PathStat`. */
  readonly virtualKind?: "localtime" | "etc-parent"
}

export interface LookupResult {
  readonly inode: InodeRecord
  readonly entryVersion: NamespaceVersion
}

export interface ReadlinkResult {
  readonly target: Uint8Array
  readonly magicLink: boolean
}

export type PreparedMutation =
  | {
      readonly kind: "create"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly pending?: PendingOptions
      readonly nodeKind: "file" | "directory" | "fifo" | "socket"
      readonly mode: number
      readonly uid: number
      readonly gid: number
      readonly exclusive: boolean
      readonly expectParentRevision?: bigint
    }
  | {
      readonly kind: "symlink"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly target: Uint8Array
      readonly uid: number
      readonly gid: number
      readonly expectParentRevision?: bigint
    }
  | {
      readonly kind: "link"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly targetIno: InodeId
      readonly expectParentRevision?: bigint
    }
  | {
      readonly kind: "unlink"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly expectEntry?: EntryVersion
      readonly expectTargetIno?: InodeId
    }
  | {
      readonly kind: "rmdir"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly expectTargetIno?: InodeId
    }
  | {
      readonly kind: "rename"
      readonly fromParent: InodeId
      readonly fromName: Uint8Array
      readonly toParent: InodeId
      readonly toName: Uint8Array
      readonly noReplace: boolean
      readonly exchange: boolean
      readonly expectSrcIno?: InodeId
      readonly expectDstIno?: InodeId | null
    }
  | {
      readonly kind: "write"
      readonly inode: InodeId
      readonly offset: bigint
      readonly bytes: Uint8Array
      readonly append: boolean
      /** A streamed synchronous write may only continue if this prefix survives. */
      readonly afterWrite?: Promise<CommitReceipt>
      /** Buffered write under Worker pressure may join an already-running barrier at 8 MiB. */
      readonly waitAtPressure?: boolean
    }
  | {
      readonly kind: "truncate"
      readonly inode: InodeId
      readonly size: bigint
    }
  | {
      readonly kind: "chmod"
      readonly inode: InodeId
      readonly mode: number
      readonly expectMetadata?: MetadataVersion
      readonly expectContent?: ContentVersion
    }
  | {
      readonly kind: "setTimes"
      readonly inode: InodeId
      readonly atimeNs?: bigint
      readonly mtimeNs?: bigint
    }
  | {
      readonly kind: "replaceSymlink"
      readonly parent: InodeId
      readonly name: Uint8Array
      readonly target: Uint8Array
      readonly uid: number
      readonly gid: number
      readonly exclusive: boolean
      readonly expectEntry?: EntryVersion
      readonly expectTargetIno?: InodeId | null
    }

/** The `kind` of every `PreparedMutation` a filesystem driver applies. */
export const MutationKind = objectFreeze({
  CREATE: "create",
  SYMLINK: "symlink",
  LINK: "link",
  UNLINK: "unlink",
  RMDIR: "rmdir",
  RENAME: "rename",
  WRITE: "write",
  TRUNCATE: "truncate",
  CHMOD: "chmod",
  SET_TIMES: "setTimes",
  REPLACE_SYMLINK: "replaceSymlink",
} as const satisfies Record<string, PreparedMutation["kind"]>)

export interface AppliedMutation {
  readonly mutationSeq: bigint
  /** In-process outcome of the diskfs epoch that received this write. */
  readonly writeWatermark?: Promise<CommitReceipt>
  /** Resident unfrozen block count sampled on the volume chain for a positive diskfs write. */
  readonly unfrozenBlocks?: number
  readonly inode?: InodeRecord
  readonly entryVersion?: NamespaceVersion
  readonly bytesWritten?: number
  readonly newOffset?: bigint
  readonly removed?: boolean
  readonly replacedInode?: InodeRecord
  readonly exchangedInode?: InodeRecord
  readonly noMutation?: boolean
}

/**
 * Canonical driver boundary (Spec Section 3.2).
 * VFS owns traversal, credentials, mounts, OFDs, locks and watch routing;
 * drivers own inode/directory storage and backing I/O.
 * Drivers are leaves: the engine calls them inside its own serialized mutations and open paths,
 * so no driver method may call back into the VFS.
 */
export interface FilesystemDriver {
  readonly kind: "tmpfs" | "diskfs" | "procfs" | "devfs" | "zoneinfofs" | "host"
  readonly volumeId: VolumeId
  readonly devId: bigint
  readonly rootInode: InodeId
  readonly readOnlyDriver: boolean

  lookup(
    context: CallerContext,
    directory: InodeId,
    name: Uint8Array,
  ): Promise<LookupResult | undefined>
  getattr(context: CallerContext, inode: InodeId): Promise<InodeRecord>
  readlink(context: CallerContext, inode: InodeId): Promise<ReadlinkResult>
  readPages(
    revision: ContentRoot,
    startPage: bigint,
    pageCount: number,
  ): Promise<readonly Uint8Array[]>
  readRange(
    context: CallerContext,
    inode: InodeId,
    offset: bigint,
    into: Uint8Array,
  ): Promise<number>
  /**
   * Up to `limit` entries of a directory, in a total order over names that the driver fixes (tmpfs
   * compares name bytes; diskfs compares length, then bytes). A page starts strictly after
   * `cursor.afterName` in that order, or at the first entry when it is absent. Across one listing,
   * every entry present for its whole duration is returned exactly once. An entry added, removed
   * or renamed while the listing runs may or may not appear, so a snapshot and a live read both
   * conform.
   */
  readDirectory(
    context: CallerContext,
    inode: InodeId,
    cursor: DirectoryCursor,
    limit: number,
  ): Promise<DirectoryPage>
  closeDirectoryCursor?(cursor: DirectoryCursor): void
  /**
   * Up to `limit` entries of a directory, in no set order, read live: no cursor, no snapshot and no
   * budget charge. Only for a caller that holds the namespace mutation lock and removes what it
   * reads (recursive unlink), so a full volume can still free space.
   */
  peekDirectory?(inode: InodeId, limit: number): readonly DirectoryEntry[]
  apply(context: CallerContext, transaction: PreparedMutation): Promise<AppliedMutation>
  sync(throughMutation: bigint, writeWatermark?: Promise<CommitReceipt>): Promise<SyncResult>
  /** Save `targetEpoch` only if it is still the current uncommitted working epoch. */
  syncAcceptedEpoch?(targetEpoch: Promise<CommitReceipt>): Promise<CommitReceipt | undefined>
  /** Best-effort background sync: skips starting a commit while storage is holding (e.g. parked). */
  syncBackground?(): Promise<CommitReceipt | undefined>

  /** Pin an immutable content snapshot for openRevision / executable leases. */
  captureRevision(context: CallerContext, inode: InodeId): Promise<ContentRoot>
  releaseRevision(revision: ContentRoot): void

  /**
   * A new open file description of `inode`, of any kind, awaited before the VFS builds it; a
   * rejection or a synchronous throw fails the open. `access` is the description's access as of
   * the open. An `O_CREAT` open awaits it inside the engine's namespace mutation.
   * Descriptions shared by `dup`, fork, spawn or descriptor passing call neither hook, and reads or
   * writes made outside a description (rooted `readFile`, archive maps) never pass through it.
   */
  openDescription?(context: CallerContext, inode: InodeId, access: DescriptionAccess): Promise<void>
  /**
   * The final close of a description `openDescription` admitted, with the same `access`. As
   * Linux's `->release()`, its outcome is ignored: an error it throws is dropped, neither `close`
   * nor an operation still in flight fails, and the release always completes. It may be async;
   * the VFS does not await it and drops its rejection too. The VFS has no channel for driver
   * errors, so a driver that must report close-time failures does so itself.
   */
  closeDescription?(inode: InodeId, access: DescriptionAccess): void | Promise<void>

  /** Pin an inode. A walk supplies its record, which can be visible only to that caller. */
  retainOpen(inode: InodeId, record?: InodeRecord): void
  /** Atomically retain an open reference unless the inode is actively being reclaimed. */
  tryRetainOpen?(inode: InodeId): boolean
  releaseOpen(inode: InodeId): void

  /**
   * Path walks pass the caller so parent lookup sees the same directories as lookup.
   * Internal operations such as watch alias fanout have no caller and see only public links.
   */
  getDirectoryParent(inode: InodeId, caller?: CallerContext): Promise<ParentLink | undefined>
  /** The parent a removed directory had, while it is still open, so `..` climbs there as on
   * Linux. `getDirectoryParent` stays undefined for it: the directory is detached. */
  getRemovedDirectoryParent?(inode: InodeId): InodeId | undefined
  getParentLinks(
    inode: InodeId,
    limit?: number,
  ): Promise<{
    readonly links: readonly ParentLink[]
    readonly truncated: boolean
  }>

  /**
   * The whole content of a file the driver generates as it is read, such as a `/proc` file. An
   * open file description renders it on a read at offset 0 or when it holds no copy, and serves
   * every other read from that copy until its last close; a reader that seeks back to 0 sees a new
   * render. Unlike Linux's `seq_file`, a seek or `pread` to another offset does not render again,
   * so every non-zero offset of one open file reads the same render. One framed read serves all
   * its chunks from one render. Such a file may report size 0, as Linux's `/proc` files do, so
   * whole-file reads take the render and read to end of file rather than trusting the size. A
   * driver without it serves each read from `readRange`.
   */
  renderFile?(context: CallerContext, inode: InodeId): Promise<Uint8Array>

  /**
   * One control write to a generated file. The driver consumes the frames as a single value.
   * Every writable file of this driver is a control file. It has no stored length or write position.
   */
  writeControl?(
    writer: CallerContext,
    inode: InodeId,
    source: Uint8Array | (() => Promise<Uint8Array | undefined>),
  ): Promise<number>

  /**
   * Synchronous SEEK_END origin for a driver with special seek rules. Return undefined to use
   * getattr's size, or throw when the inode does not support seeking from the end.
   */
  seekEnd?(inode: InodeId): bigint | undefined

  /** Optional device resource write hook (for /dev/null, /dev/zero, /dev/ptmx). */
  writeDevice?(context: CallerContext, inode: InodeId, bytes: Uint8Array): Promise<number>

  /** Optional check that a file has no write-blocking seals (e.g. `F_SEAL_WRITE`) before no-op allocate. */
  assertWriteUnsealed?(inode: InodeId): void

  /** Optional rollback notification hook for namespace-wide linearized walks. */
  onRollback?(listener: () => void): () => void

  /**
   * What `statfs` reports about the filesystem `inode` lives on. It takes the inode because one
   * driver can serve several Linux filesystems: devfs answers devpts beneath `/dev/pts`. The mount
   * adds the identity and flags. A driver without it answers `ENOSYS`, as a Linux superblock without
   * `->statfs` does.
   */
  statfs?(inode: InodeId): Promise<FilesystemUsage>

  release(): Promise<void>

  /**
   * For a driver whose release makes a last commit: resolves once that commit has landed or failed,
   * with why writes the driver took may be lost, also when an earlier fault left nothing to try.
   */
  whenLastCommitted?(): Promise<readonly unknown[]>
}
