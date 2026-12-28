/** The plain file calls of the page, with their options, answers and errors. */
import type { FilesystemRuntimeOptions, MountSpec } from "./mounts.ts"
import type { PendingHandler } from "./pending.ts"
import type {
  BytePath,
  OperationId,
  ReconcileResult,
  RootedFilesystem,
  RootOptions,
  SyncResult,
  VolumeId,
} from "./rooted.ts"
import type { OwnerLoss } from "../../../vfs/runtime-error.ts"
import type { RuntimeStartupStage } from "../../../vfs/shared/startup-stage.ts"

/** @public Lifecycle status reported by the shared filesystem state observer. */
export const SharedFilesystemStatus = Object.freeze({
  Opening: "opening",
  Waiting: "waiting",
  Ready: "ready",
  Failed: "failed",
  Disposed: "disposed",
} as const)

export type SharedFilesystemStatus =
  (typeof SharedFilesystemStatus)[keyof typeof SharedFilesystemStatus]

export interface SharedFilesystemState {
  readonly status: SharedFilesystemStatus
  readonly error?: Error
  readonly lockGrantedAt?: number
  /**
   * A ready filesystem let go of its OPFS storage while the page is hidden. Processes stay in
   * memory and storage requests wait until it reattaches; the status stays `Ready`.
   */
  readonly parked?: boolean
}

/**
 * A page was closed, loaded again or ended while it was hidden, before the disk had its last changes, and they are gone. `onError` of
 * the next page with that workspace hears of it once, and so does a page that has it already. The error is told apart by its `name`.
 * See docs/storage.md.
 */
export interface ChangesLostError extends Error {
  readonly name: "ChangesLostError"
  /** The name of the workspace. */
  readonly workspace: string
  /** All that was changed until then is there, in ms since 1970. 0 when nothing was saved before, or nobody can say it. */
  readonly since: number
  /** When that page was closed, or hidden if it has ended after that without another word. */
  readonly until: number
}

/**
 * Called with each new state. The filesystem does not wait for a returned promise, and a
 * rejection from it is the observer's own to report.
 */
export type SharedFilesystemStateObserver = (
  state: SharedFilesystemState,
) => void | PromiseLike<void>

export interface StatOptions {
  readonly follow?: boolean
}

export interface DirectoryHandleLease {
  readonly handle: number
  release(): void
}

export type ResolvedEntry = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" | "fifo" }
  | { readonly kind: "symlink"; readonly target: string }
)

export interface RemoveCondition {
  readonly ifContent: Uint8Array
}

export interface SharedFilesystemOptions {
  /** Storage engine for `/`: `"opfs"` or `"memory"` (default `"memory"`). */
  readonly storage?: StorageKind
  /** Persistent workspace identifier (used when `storage` is `"opfs"`). */
  readonly name?: string
  /** Behavior when another live owner holds the persistent workspace lease. */
  readonly onBusy?: "error" | "wait"
  /**
   * Workspace ownership: `onBusy` (overrides the flat option), `reloadGraceMs` to
   * await a reloading page's lease before failing busy, and `signal` to abandon startup.
   */
  readonly workspaceOwnership?: FilesystemRuntimeOptions["workspaceOwnership"]
  /** Optional explicit 32-char lowercase hex machine-id(5) served via `/etc/machine-id`. */
  readonly machineId?: string
  /** Optional explicit IANA timezone identifier served via `/etc/localtime -> /usr/share/zoneinfo/<timezone>`. */
  readonly timezone?: string
  /** Called whenever lifecycle state changes. */
  readonly onStateChange?: SharedFilesystemStateObserver
  /**
   * Explicit mount list replacing the default layout; it must mount `/` first.
   */
  readonly mounts?: readonly MountSpec[]
  /** Aggregate memory budget shared by every tmpfs mount. */
  readonly filesystemBudget?: FilesystemRuntimeOptions["filesystemBudget"]
  /**
   * Once disposal has ended the kernel's parked waits (workspace and file locks, watch reads),
   * how long the page may see no answer and no finished storage call while a request waits on the
   * kernel, final sync included, before it stops the kernel's Worker (default 10,000 ms, at most
   * 2,147,483,647). Each answer and each finished storage call it hears of restarts it, which
   * is at most every 100 ms. Waits on guest code never count. Unsynced writes may be lost.
   */
  readonly shutdownTimeoutMs?: number
}

export interface PathStat {
  /**
   * The bytes are still to come. `size` is right for a file of `createPending`. For an installed program without a receipt
   * nobody knows it before the program is loaded, which a read does.
   */
  readonly pending?: true
  readonly kind: "file" | "dir" | "socket" | "fifo" | "symlink"
  /**
   * The filesystem holding the node: each mount, such as the root store, `/tmp`, `/proc` or
   * `/dev`, has its own. Two paths name one node only when both `dev` and `ino` match.
   */
  readonly dev: number
  /** The node's number within its filesystem. */
  readonly ino: number
  readonly nlink: number
  readonly size: number
  readonly atime: number
  readonly mtime: number
  readonly ctime: number
  readonly mode: number
  /** The link text when `kind` is `"symlink"`. */
  readonly target?: string
}

/** @public Storage engine selector for the runtime filesystem root. */
export type StorageKind = "opfs" | "memory"

export interface EntryStat {
  ino: number
  mtime: number
  ctime: number
}

export type LeafEntry = EntryStat &
  ({ kind: "file" } | { kind: "socket" } | { kind: "fifo" } | { kind: "symlink"; target: string })

export type EntryMetadata = LeafEntry | (EntryStat & { kind: "dir" })

export type Entry = LeafEntry | (EntryStat & { kind: "dir"; children: Map<string, EntryMetadata> })

/** Directory prefixes materialized lazily on ENOENT. */
export interface LazyPathSpec {
  readonly prefixes: readonly string[]
}

/** Registration handle returned by `runtime.filesystem.registerLazyPaths`. */
export interface LazyPathRegistration {
  /** Remove materialized prefixes and bump epoch so concurrent misses retry once. */
  markMaterialized(spec: Partial<LazyPathSpec>): void
  /** Unregister all remaining prefixes and stop intercepting ENOENT. */
  dispose(): void
}

/** Consumer-supplied async materializer invoked with a per-flight `AbortSignal`. */
export type LazyPathMaterializer = (path: string, signal: AbortSignal) => Promise<void>

export class FileSizeLimitError extends Error {
  override readonly name = "FileSizeLimitError"
  readonly code = "FILE_SIZE_LIMIT_EXCEEDED" as const
  constructor(
    readonly path: string,
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`File ${path} (${size} bytes) exceeds limit (${maxBytes} bytes)`)
  }
}

export interface ReadFileOptions {
  readonly maxBytes?: number
  readonly signal?: AbortSignal
}

export interface WriteFileOptions {
  readonly mode?: number
  readonly exclusive?: boolean
  readonly durable?: boolean
  readonly ifContent?: Uint8Array
}

export interface DurableWriteReceipt {
  readonly path: string
  readonly durable: true
}

export class DurableWriteError extends Error {
  override readonly name = "DurableWriteError"
  constructor(
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

/**
 * Stages in order: `opening`, then for each workspace mount `lock-waiting` (only while another
 * owner holds the lock), `lock-acquired`, `storage-handoff` (once per file a previous owner's
 * handle still holds, `detail` the browser's error) and `storage-ready`, then `ready` or `failed`.
 */
export type RuntimeStartupObserver = (stage: RuntimeStartupStage, detail?: unknown) => void

export interface VfsDescriptor {
  readonly implementation: string
  readonly persistent: boolean
  readonly storage: "opfs" | "memory"
}

export interface FilesystemWatchHandle {
  readonly closed: Promise<void>
  close(): void
}

export interface FilesystemWatchOptions {
  readonly recursive?: boolean
  readonly onBatch?: (batch: WatchBatch) => void
  readonly onEvent?: (batch: WatchBatch) => void
  readonly onError?: (error: Error) => void
  readonly onClose?: () => void
}

export interface WatchEvent {
  readonly type: "change" | "rename"
  readonly id: bigint
  readonly name: string | null
}

export type WatchBatch =
  | { readonly kind: "events"; readonly events: readonly WatchEvent[] }
  | { readonly kind: "overflow"; readonly interrupted?: true; readonly events: readonly [] }
  | { readonly kind: "closed"; readonly events: readonly [] }

/** One pixel/cell rectangle within a 2D image laid out in a file. */
export interface ReadRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Generic file-scoped damaged-rectangle read request (Wayland-agnostic). */
export interface ReadRectsRequest {
  readonly handle: number
  readonly offset: number | bigint
  readonly width: number
  readonly height: number
  readonly stride: number
  readonly bytesPerPixel: number
  readonly rects: readonly ReadRect[]
}

/** `runtime.filesystem`: the whole file tree of the runtime, seen as root. */
export interface RuntimeFilesystem {
  /** The storage the root actually opened on, once `ready()` resolves. */
  readonly vfs: VfsDescriptor
  readonly state: SharedFilesystemState
  readonly machineId: string | undefined
  readonly timezone: string
  readonly ownershipLost: boolean
  /**
   * Called once when the runtime loses its workspaces, with why. A loss during startup calls it
   * before `ready()` rejects. A listener set after the loss is not called; read `ownershipLost`.
   */
  onOwnershipLost?: ((loss: OwnerLoss) => void) | undefined
  onStateChange?: SharedFilesystemStateObserver | undefined
  ready(signal?: AbortSignal): Promise<void>
  stat(path: string, options?: StatOptions): Promise<PathStat | undefined>
  lookup(path: string): Promise<Entry | undefined>
  /** Walk the path in the kernel; lexical `..` cancellation is not resolution. */
  resolvePath(path: string): Promise<ResolvedEntry | undefined>
  readFile(path: string, options?: ReadFileOptions): Promise<Uint8Array | undefined>
  readText(path: string, options?: ReadFileOptions): Promise<string | undefined>
  writeFile(path: string, content: string | Uint8Array, options?: WriteFileOptions): Promise<void>
  /**
   * Write and commit durably. Resolves only with a real durable commit receipt; a volatile
   * mount such as tmpfs cannot earn one, so the write rejects with `DurableWriteError`.
   */
  writeFileDurable(
    path: string,
    content: string | Uint8Array,
    options?: WriteFileOptions,
  ): Promise<DurableWriteReceipt>
  listFiles(path?: string): Promise<string[]>
  mkdirp(path: string): Promise<void>
  /** Change POSIX mode bits on `path`, following symlinks across the full page namespace. */
  chmod(path: string, mode: number): Promise<void>
  move(from: string, to: string): Promise<void>
  /**
   * Remove a file, a link, or a directory with everything in it. Resolves to `false` when nothing is there. A directory stays when a
   * volume is mounted in it (`EBUSY`). When another directory gets its name meanwhile, that one stays: `ESTALE`, or `EXDEV` if it is on
   * another volume.
   */
  remove(path: string, condition?: RemoveCondition): Promise<boolean>
  /** Every mount's commit or volatile barrier. */
  sync(): Promise<readonly SyncResult[]>
  watch(path: string, options?: FilesystemWatchOptions): FilesystemWatchHandle
  /** Share one download per pending file across guest opens and program starts. */
  servePending(handler: PendingHandler): { dispose(): void }
  /**
   * Register directory prefixes that materialize lazily on `ENOENT` across guest path lookups and
   * program starts, outside serialized mutations.
   */
  registerLazyPaths(spec: LazyPathSpec, materialize: LazyPathMaterializer): LazyPathRegistration
  /** A root capability: calls that stay inside one directory. */
  root(path: BytePath, options?: RootOptions): Promise<RootedFilesystem>
  reconcile(volume: VolumeId, operation: OperationId): Promise<ReconcileResult>
  directoryHandle(path: string): Promise<DirectoryHandleLease>
  openReadFileHandle(path: string): Promise<number>
  closeReadFileHandle(handle: number): Promise<void>
  readRects(request: ReadRectsRequest): Promise<ArrayBuffer>
  /** A private port on which another Worker can call `readRects`; see `VfsReadRectsClient`. */
  createReadRectsPort(): Promise<MessagePort>
}
