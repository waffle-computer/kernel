import type { BootedTerminal } from "../../core/terminal-handle.js"
import type {
  BytePath,
  CommitReceipt,
  EntryVersion,
  InodeStat,
  InodeVersion,
  LockRequest,
  MountInfo,
  OpenOptions,
  PathStat,
  PendingIdentity,
  PendingOptions,
  RootedCommonOperations,
  SyncResult,
  VolumeId,
} from "../types.js"

export type { CommitReceipt }
/** @public Named by the generated declaration-acceptance fixture in tests/vfs-public-types.test.ts. */
export type { EntryVersion }

export type WorkspaceId = string
export type OperationId = string
export const Durability = Object.freeze({ VISIBLE: "visible", DURABLE: "durable" } as const)
export type Durability = (typeof Durability)[keyof typeof Durability]

export const MAX_BATCH_STAT_PATHS = 256

export const StatManyStatus = Object.freeze({
  OK: "ok",
  MISSING: "missing",
  ERROR: "error",
} as const)

export type StatManyOutcome =
  | { readonly status: "ok"; readonly stat: PathStat }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly error: Error }

export interface DurableReceipt extends CommitReceipt {
  readonly effect: "published"
  readonly operation: OperationId
  readonly version: EntryVersion
}

export interface RetirementReceipt extends CommitReceipt {
  readonly effect: "detached-tree"
  readonly operation: OperationId
  readonly removed: EntryVersion
  readonly retirement: string
}

export type OperationReceipt = DurableReceipt | RetirementReceipt

export type ReconcileResult =
  | { readonly status: "committed"; readonly receipt: OperationReceipt }
  | { readonly status: "not-committed" }
  | { readonly status: "unknown"; readonly reason: "expired" | "unavailable" }

export type MountSpec = { readonly createMountPoint?: boolean } & (
  | {
      readonly at: BytePath
      readonly type: "tmpfs"
      readonly maxBytes?: number
      readonly rootMode?: number
      readonly noexec?: boolean
    }
  | {
      readonly at: BytePath
      readonly type: "diskfs"
      readonly workspace: WorkspaceId
      readonly readOnly?: boolean
      readonly noexec?: boolean
      readonly nodev?: boolean
    }
  | {
      readonly at: BytePath
      /** One non-root Linux directory per kernel, available through nodeWorkers(). */
      readonly type: "host"
      readonly hostPath: string
      readonly readOnly?: boolean
      readonly noexec?: boolean
      readonly crossMounts?: boolean
      readonly owner?: { readonly uid: number; readonly gid: number }
    }
  | { readonly at: BytePath; readonly type: "procfs" }
  | { readonly at: BytePath; readonly type: "devfs" }
  | { readonly at: BytePath; readonly type: "zoneinfofs" }
)

interface FilesystemBudget {
  readonly cleanBytes: number
  readonly dirtyBytes: number
  readonly metadataBytes: number
  readonly scratchBytes: number
  readonly transportBytes: number
  readonly controlBytes: number
  readonly tmpfsBytes: number
}

interface WorkspaceOwnershipOptions {
  readonly onBusy?: "error" | "wait"
  readonly reloadGraceMs?: number
  /**
   * Once the workspace lock is held, how long each OPFS file open waits for a previous owner's
   * handle on that file to close (default 20,000 ms). Startup reports the wait as the
   * `storage-handoff` stage and fails with `STORAGE_HANDOFF_TIMEOUT` when it runs out; later, an
   * open that runs out fails with `EIO`. `signal` and disposal end the wait early.
   */
  readonly handoffTimeoutMs?: number
  /**
   * Whether a hidden page lets go of its OPFS storage while its processes stay in memory, so
   * another tab can open the workspace (default `"auto"`). `"auto"` parks where the engine
   * freezes hidden pages: iOS and touch-only Android. `"hidden"` parks on every hidden page, and
   * `"never"` syncs instead. Every policy tries to park on entry to the back/forward cache. A
   * visible page takes storage back and resumes in place if nobody wrote the workspace
   * meanwhile; otherwise `onOwnershipLost` reports `superseded`.
   */
  readonly park?: "auto" | "hidden" | "never"
  readonly signal?: AbortSignal
}

export interface FilesystemRuntimeOptions {
  readonly mounts?: readonly MountSpec[]
  /** Only `tmpfsBytes`, the aggregate memory every tmpfs mount shares, is enforced. */
  readonly filesystemBudget?: Partial<Pick<FilesystemBudget, "tmpfsBytes">>
  readonly workspaceOwnership?: WorkspaceOwnershipOptions
  /**
   * Default IANA timezone identifier exposed via `/etc/localtime -> /usr/share/zoneinfo/<timezone>`.
   * When omitted, resolves the host's ambient `Intl` timezone once (falling back to `"UTC"`).
   * Invalid or non-matching explicit identifiers throw synchronously at runtime construction.
   */
  readonly timezone?: string
}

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
 * One file's bytes as they were when the reader was opened. Memory and OPFS storage keep
 * those bytes while the reader is open. A filesystem that cannot, such as a host directory mount,
 * fails `read` with `ESTALE` once the file changes; open a new reader to read the new bytes.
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

export interface TreeStage {
  readonly root: RootedFilesystem
  seal(): Promise<SealedTree>
  abort(): Promise<void>
}

export interface SealedTree {
  readonly identity: string
  release(): Promise<void>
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

export interface TreePublishOptions<D extends Durability> {
  readonly operation: OperationId
  readonly exclusive: true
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
  statMany(
    paths: readonly BytePath[],
    options?: { readonly follow?: boolean },
  ): Promise<readonly StatManyOutcome[]>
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
  stageTree(): Promise<TreeStage>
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
  publishTree<D extends Durability>(
    path: BytePath,
    tree: SealedTree,
    options: TreePublishOptions<D>,
  ): Promise<Publication<D>>
  unpublishTree(
    path: BytePath,
    options: {
      readonly operation: OperationId
      readonly ifVersion: EntryVersion
      readonly durability: "durable"
    },
  ): Promise<RetirementReceipt>
  reconcile(operation: OperationId): Promise<ReconcileResult>
}

export interface MountManager {
  /** Snapshot of the kernel's mount table. Throws the latched error after owner loss. */
  list(): readonly MountInfo[]
  mount(spec: MountSpec): Promise<MountInfo>
  bind(
    source: RootedFilesystem,
    at: BytePath,
    options: { readonly readOnly: boolean },
  ): Promise<MountInfo>
  unmount(id: string, options?: { readonly detach?: boolean }): Promise<void>
}

/** @public A package entry exports it because public signatures name it. */
export interface SurfaceCapability {
  readonly id: string
}

/** @public A package entry exports it because public signatures name it. */
export interface SurfaceView {
  readonly id: string
}

/** @public The leader's endpoint for a shared terminal. */
export interface SharedTerminalLocal extends BootedTerminal {
  /**
   * Send a terminal emulator reply without taking size control. Returns the number of bytes
   * accepted. Retry the remainder after writable() if the terminal accepts zero bytes.
   */
  reply(bytes: Uint8Array): number
}

/**
 * @public A terminal the leader page shares with views of its runtime; `shareTerminal` from
 * `@waffle-os/runtime/workspaces` makes one.
 */
export interface SharedTerminal {
  readonly id: string
  readonly title: string
  /**
   * The leader's own end of the terminal: attach the leader's UI to it in place of the terminal.
   * Its reads pace the terminal's output, its input and size count as the leader's, and closing
   * it closes the terminal.
   */
  readonly local: SharedTerminalLocal
}

/** @public One shared terminal a view may watch, and whether it may type into it. */
export interface TerminalGrant {
  readonly terminal: SharedTerminal
  readonly writable: boolean
}

/**
 * @public A view's end of a shared terminal, shaped like the terminal a UI attaches to. Closing
 * it detaches this view only.
 */
export interface RemoteTerminal {
  readonly id: string
  readonly title: string
  /** The view may only watch: `write` accepts nothing. */
  readonly readOnly: boolean
  /** The terminal's output: first `ESC c` and the recent scrollback, then live output. */
  readonly output: ReadableStream<Uint8Array>
  /** Queue input for the leader. Returns the bytes accepted, 0 while the input window is full. */
  write(bytes: Uint8Array): number
  /** Resolves once the input window has room; rejects once the view's end is closed. */
  writable(): Promise<void>
  /** This view's size. It applies once this view has typed, until another party types. */
  resize(cols: number, rows: number): void
  close(): void
  closeAndDrain(): Promise<void>
}

export interface RuntimeViewGrants {
  readonly filesystem?: { readonly root: RootedFilesystem; readonly writable: boolean }
  readonly terminals?: readonly TerminalGrant[]
  readonly surfaces?: readonly SurfaceCapability[]
}

export interface RuntimeView {
  readonly filesystem?: RootedFilesystem
  /** The terminals this view may use now. */
  readonly terminals: readonly RemoteTerminal[]
  readonly surfaces: readonly SurfaceView[]
  /** What the leader last published with `lease.publish`, for a follower's view. */
  readonly state: JsonValue | undefined
  /** Called with the new list whenever a terminal is added or removed, or the view ends. */
  onTerminalsChange: ((terminals: readonly RemoteTerminal[]) => void) | undefined
  /** Called with each state the leader publishes. */
  onStateChange: ((state: JsonValue) => void) | undefined
  disconnect(): void
}

/**
 * @public Re-exported from `@waffle-os/runtime/workspaces` so apps can type metadata values.
 * A value JSON can carry exactly: no `undefined`, functions, non-finite numbers or class instances.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/**
 * App-defined data stored on a workspace's catalog row, so a page can show it from `list()`
 * without opening the workspace. At most `MAX_WORKSPACE_METADATA_BYTES` of UTF-8 JSON.
 */
export type WorkspaceMetadata = { readonly [key: string]: JsonValue }

export interface WorkspaceInfo {
  readonly id: WorkspaceId
  readonly name: string
  readonly backend: "opfs"
  readonly format: "waffle-diskfs-v1"
  readonly retention: "best-effort" | "persistent" | "unknown"
  readonly metadata: WorkspaceMetadata
  /** Starts at 1 when the workspace is created and grows by one with every metadata write. */
  readonly metadataVersion: number
}

/** How `list()` and `inspect()` read. */
export interface WorkspaceReadOptions {
  /**
   * Also report `openElsewhere`. This asks `navigator.locks.query()`, which in Chromium evicts
   * every page of the origin that holds a Web Lock from the back/forward cache. Without it a read
   * touches only the catalog.
   */
  readonly liveness?: boolean
}

/** A catalog row as `list()` and `inspect()` report it. */
export interface WorkspaceListing extends WorkspaceInfo {
  /**
   * Present when the read asked for `liveness`. Another owner held the workspace when `list()` or
   * `inspect()` read it: a runtime or session in some page, tab or worker of this origin, other
   * than a session or export this API object holds itself. A snapshot for display only: the owner
   * may let go at once. `open()` and its `EBUSY` decide ownership.
   */
  readonly openElsewhere?: boolean
}

export interface WorkspaceSession {
  readonly filesystem: RootedFilesystem
  readonly info: WorkspaceInfo
  readonly volume: VolumeId
  reconcile(operation: OperationId): Promise<ReconcileResult>
  close(): Promise<void>
}

export interface ArchiveLimits {
  readonly maxEntries: number
  readonly maxLogicalBytes: bigint
  readonly maxStoredBytes: bigint
}

export type WorkspaceRemovalResult = { readonly status: "deleted" }

export interface WorkspacesApi {
  create(options: {
    readonly name: string
    readonly metadata?: WorkspaceMetadata
  }): Promise<WorkspaceInfo>
  list(options?: WorkspaceReadOptions): Promise<readonly WorkspaceListing[]>
  inspect(id: WorkspaceId, options?: WorkspaceReadOptions): Promise<WorkspaceListing>
  /**
   * Replace a workspace's metadata without opening it. Last write wins, unless `ifVersion` is
   * given: then the write fails `ESTALE` when another write landed first. Data JSON cannot carry
   * exactly fails `EINVAL`; more than `MAX_WORKSPACE_METADATA_BYTES` fails `EFBIG`.
   */
  setMetadata(
    id: WorkspaceId,
    metadata: WorkspaceMetadata,
    options?: { readonly ifVersion?: number },
  ): Promise<WorkspaceInfo>
  open(
    id: WorkspaceId,
    options?: {
      readonly writable?: boolean
      readonly onBusy?: "error" | "wait"
      readonly signal?: AbortSignal
    },
  ): Promise<WorkspaceSession>
  /**
   * Delete a workspace. While the removal has changed nothing, aborting `signal` ends its waits for
   * the catalog and for OPFS handles, and rejects with `EINTR`. Once it has marked the workspace
   * deleted, it finishes instead.
   */
  remove(
    id: WorkspaceId,
    options?: { readonly signal?: AbortSignal },
  ): Promise<WorkspaceRemovalResult>
  /**
   * Erase the named root volume `name` (a `filesystem: { storage: "opfs", name }` root, never a
   * catalog workspace) when its mount fails `CORRUPT_DISK`, so the next boot formats it fresh.
   * Takes the workspace lock without waiting (`EBUSY` while anything holds it). A volume that
   * mounts fails `EINVAL`, as does a catalog id; a newer build's volume fails `UNSUPPORTED_FORMAT`.
   * A volume that does not exist resolves. Checks the OPFS root before each attempt to delete: if it
   * has changed, fails `OWNER_LOST`, and the page needs a reload. Fails `ENOTSUP` without OPFS
   * volumes.
   */
  eraseCorrupt(name: string): Promise<void>
  export(
    id: WorkspaceId,
    options?: { readonly signal?: AbortSignal; readonly limits?: Partial<ArchiveLimits> },
  ): ReadableStream<Uint8Array>
  /**
   * Create a workspace from an archive. Aborting `signal` rejects with the abort's reason or, while
   * the archive is read, an `ArchiveError` `ABORTED`. It ends every wait for the catalog, for OPFS
   * handles and for the volume to close, but a catalog write under way finishes first. The
   * unfinished workspace is never listed, and is deleted in the background. An import that had
   * already failed by itself rejects with that failure. An abort that arrives after the workspace
   * was published is ignored.
   */
  import(
    source: ReadableStream<Uint8Array>,
    options: {
      readonly name: string
      readonly signal?: AbortSignal
      readonly limits?: Partial<ArchiveLimits>
    },
  ): Promise<WorkspaceInfo>
}
