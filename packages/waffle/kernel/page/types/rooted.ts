/** `runtime.filesystem.root()`: open files, links, locks, and files that are replaced in one step. */
import type { PendingIdentity, PendingOptions } from "./pending.ts"

export type BytePath = string | Uint8Array

export type InodeId = bigint

export type VolumeId = string

export type FileIdentity = string

/** @public A package entry exports it because public signatures name it. */
export type ContentVersion = string

/** @public A package entry exports it because public signatures name it. */
export type MetadataVersion = string

/** @public A package entry exports it because public signatures name it. */
export type NamespaceVersion = string

export type NodeKind = "file" | "directory" | "symlink" | "socket" | "fifo" | "device"

export interface InodeVersion {
  readonly file: FileIdentity
  readonly content: ContentVersion
  readonly metadata: MetadataVersion
}

export interface EntryVersion extends InodeVersion {
  readonly entry: NamespaceVersion
}

export interface InodeStat {
  readonly pending?: true
  readonly kind: NodeKind
  readonly dev: bigint
  readonly ino: InodeId
  readonly nlink: bigint
  readonly size: bigint
  readonly blocks: bigint
  readonly mode: number
  readonly uid: number
  readonly gid: number
  readonly atimeNs: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
  /** A character device's number in musl's `dev_t` layout; absent for every other inode. */
  readonly rdev?: bigint
  readonly inodeSealed?: boolean
  readonly treeSealed?: boolean
  readonly version: InodeVersion
}

export interface PathStat extends InodeStat {
  readonly version: EntryVersion
}

export interface DirectoryEntry {
  readonly name: Uint8Array
  readonly ino: InodeId
  readonly kind: NodeKind
}

export interface CommitReceipt {
  readonly kind: "durable"
  readonly volume: VolumeId
  readonly commit: bigint
  readonly throughMutation: bigint
}

/** @public A package entry exports it because public signatures name it. */
export interface VolatileBarrier {
  readonly kind: "volatile"
  readonly throughMutation: bigint
}

export type SyncResult = CommitReceipt | VolatileBarrier

export interface OpenOptions {
  readonly access: "read" | "write" | "readwrite" | "search" | "path"
  readonly create?: boolean
  readonly exclusive?: boolean
  readonly truncate?: boolean
  readonly append?: boolean
  readonly sync?: boolean
  readonly noFollow?: boolean
  readonly directory?: boolean
  readonly mode?: number
}

export interface LockRequest {
  readonly style: "flock" | "posix" | "ofd"
  readonly type: "shared" | "exclusive" | "unlock"
  readonly whence?: "set" | "current" | "end"
  readonly start?: bigint
  readonly length?: bigint
  readonly wait?: boolean
  readonly signal?: AbortSignal
}

export interface RootOptions {
  /** Open the folder and use its paths with the permissions and ownership of a program. */
  readonly asUser?: boolean
  readonly binding?: "entry" | "inode"
  readonly absoluteSymlinks?: "in-root" | "reject"
  /**
   * `"reject"` refuses to traverse any symlink, wherever it sits in a path, with `ELOOP`, like
   * Linux `RESOLVE_NO_SYMLINKS`. Calls that act on a final link itself (`stat` with
   * `follow: false`, `readlink`, `unlink`, `rename`) still work. Overrides `absoluteSymlinks`.
   */
  readonly symlinks?: "reject"
}

/**
 * `recursive: true` removes a file, a symlink or a whole directory tree, like `rm -rf`, without
 * following any symlink: a link in the tree is removed, not its target, and a link earlier in the
 * path fails with `ELOOP`. It returns `false` for a missing entry and refuses with `EBUSY`, before
 * removing anything, a tree with a mount anywhere inside it.
 */
export interface UnlinkOptions {
  readonly recursive?: boolean
  /** Check the selected name before removal begins. Children have their own versions. */
  readonly ifVersion?: EntryVersion
}

export interface WatchChange {
  readonly kind: "create" | "remove" | "modify" | "metadata" | "rename"
  readonly entryKind: NodeKind
  readonly path: Uint8Array
  readonly from?: Uint8Array
  readonly file: FileIdentity
}

export type WatchBatch =
  | {
      readonly kind: "changes"
      readonly mutation: bigint
      readonly changes: readonly WatchChange[]
    }
  | { readonly kind: "durable"; readonly receipt: CommitReceipt }
  | { readonly kind: "gap"; readonly reason: "overflow" | "reopened" | "replaced" }

export interface RootedCommonOperations {
  readonly volume: VolumeId
  stat(path: BytePath, options?: { readonly follow?: boolean }): Promise<PathStat>
  readFile(
    path: BytePath,
    options?: { readonly maxBytes?: number },
  ): Promise<{ readonly bytes: Uint8Array; readonly version: EntryVersion }>
  mkdir(
    path: BytePath,
    options?: { readonly mode?: number; readonly recursive?: boolean },
  ): Promise<void>
  link(existing: BytePath, destination: BytePath): Promise<void>
  symlink(target: BytePath, destination: BytePath): Promise<void>
  readlink(path: BytePath): Promise<Uint8Array>
  chmod(
    path: BytePath,
    mode: number,
    options?: { readonly ifVersion?: EntryVersion },
  ): Promise<EntryVersion>
  setTimes(
    path: BytePath,
    times: { readonly atimeNs?: bigint; readonly mtimeNs?: bigint },
    options?: { readonly follow?: boolean },
  ): Promise<void>
  rename(
    from: BytePath,
    to: BytePath,
    options?: {
      readonly noReplace?: boolean
      readonly exchange?: boolean
      /** The directory entry at `from` must still have this version. */
      readonly ifVersion?: EntryVersion
    },
  ): Promise<void>
  unlink(path: BytePath, options?: UnlinkOptions): Promise<boolean>
  rmdir(path: BytePath): Promise<void>
  readdir(
    path: BytePath,
    options?: { readonly pageEntries?: number },
  ): AsyncIterable<readonly DirectoryEntry[]>
  watch(options?: {
    readonly recursive?: boolean
    readonly signal?: AbortSignal
  }): AsyncIterable<WatchBatch>
  sync(): Promise<SyncResult>
  close(): Promise<void>
}

export type OperationId = string

export const Durability = Object.freeze({ VISIBLE: "visible", DURABLE: "durable" } as const)

export type Durability = (typeof Durability)[keyof typeof Durability]

export interface DurableReceipt extends CommitReceipt {
  readonly effect: "published"
  readonly operation: OperationId
  readonly version: EntryVersion
}

export type OperationReceipt = DurableReceipt

export type ReconcileResult =
  | { readonly status: "committed"; readonly receipt: OperationReceipt }
  | { readonly status: "not-committed" }
  | { readonly status: "unknown"; readonly reason: "expired" | "unavailable" }

export interface OpenFile {
  stat(): Promise<InodeStat>
  read(into: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>
  write(bytes: Uint8Array, options?: { readonly offset?: bigint }): Promise<number>
  seek(offset: bigint, whence: "start" | "current" | "end"): Promise<bigint>
  truncate(size: bigint): Promise<void>
  sync(): Promise<SyncResult>
  lock(request: LockRequest): Promise<void>
  duplicate(): Promise<OpenFile>
  close(): Promise<void>
}

/**
 * One file's bytes as they were when the reader was opened. No filesystem keeps them after a change: `read` fails with
 * `ESTALE` then, and a new reader has the new bytes.
 */
export interface RevisionReader {
  readonly version: InodeVersion
  readonly size: bigint
  /** Copy bytes from `offset`; fails with `ESTALE` when the filesystem no longer has this revision. */
  read(into: Uint8Array, offset: bigint): Promise<number>
  close(): Promise<void>
}

export interface FileStage {
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<void>
  seal(): Promise<void>
  abort(): Promise<void>
}

/** @public A package entry exports it because public signatures name it. */
export type EntryCondition =
  | { readonly ifVersion: EntryVersion; readonly exclusive?: never }
  | { readonly exclusive: true; readonly ifVersion?: never }
  | { readonly ifVersion?: never; readonly exclusive?: false }

export type PublishOptions<D extends Durability> = EntryCondition & {
  readonly operation: OperationId
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly followFinalSymlink?: boolean
  readonly durability: D
}

export type CompletePublishOptions<D extends Durability> = PublishOptions<D> & {
  readonly mode?: number
}

export type ReplaceContentOptions<D extends Durability> = {
  readonly operation: OperationId
  readonly ifVersion?: EntryVersion
  readonly exclusive?: never
  readonly ifSize?: bigint
  readonly ifSingleLink?: boolean
  readonly followFinalSymlink?: boolean
  readonly durability: D
}

export type SymlinkPublishOptions<D extends Durability> = EntryCondition & {
  readonly operation: OperationId
  readonly durability: D
}

export type Publication<D extends Durability = Durability> = {
  readonly visible: {
    readonly durability: "visible"
    readonly version: EntryVersion
    readonly mutation: bigint
  }
  readonly durable: {
    readonly durability: "durable"
    readonly version: EntryVersion
    readonly mutation: bigint
    readonly receipt: DurableReceipt
  }
}[D]

export interface RootedFilesystem extends RootedCommonOperations {
  open(path: BytePath, options: OpenOptions): Promise<OpenFile>
  openRevision(path: BytePath): Promise<RevisionReader>
  linkFrom(source: RootedFilesystem, existing: BytePath, destination: BytePath): Promise<void>
  createPending(path: BytePath, options: PendingOptions): Promise<void>
  fillPending(
    file: PendingIdentity,
    stage: FileStage,
    options: { readonly durability: Durability },
  ): Promise<void>
  stageFile(options?: { readonly mode?: number }): Promise<FileStage>
  replaceFile<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: PublishOptions<D>,
  ): Promise<Publication<D>>
  replaceFile<D extends Durability>(
    path: BytePath,
    bytes: Uint8Array,
    options: CompletePublishOptions<D>,
  ): Promise<Publication<D>>
  replaceContent<D extends Durability>(
    path: BytePath,
    stage: FileStage,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>>
  replaceContent<D extends Durability>(
    path: BytePath,
    bytes: Uint8Array,
    options: ReplaceContentOptions<D>,
  ): Promise<Publication<D>>
  replaceSymlink<D extends Durability>(
    path: BytePath,
    target: BytePath,
    options: SymlinkPublishOptions<D>,
  ): Promise<Publication<D>>
  reconcile(operation: OperationId): Promise<ReconcileResult>
}
