import type { FileHandle } from "../core/filesystem.js"
import type { FilesystemRuntimeOptions, MountSpec } from "../vfs/public/types.js"
import type { StorageKind } from "../vfs/worker/shared-fs-helpers.js"
import type { WorkerSource } from "./worker/source.js"

/** @public Lifecycle status reported by the shared filesystem state observer. */
export const SharedFilesystemStatus = {
  Opening: "opening",
  Waiting: "waiting",
  Ready: "ready",
  Failed: "failed",
  Disposed: "disposed",
} as const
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
  readonly handle: FileHandle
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
   * Spec §12 workspace ownership: `onBusy` (overrides the flat option), `reloadGraceMs` to
   * await a reloading page's lease before failing busy, and `signal` to abandon startup.
   */
  readonly workspaceOwnership?: FilesystemRuntimeOptions["workspaceOwnership"]
  /** Custom worker source (URL, string, or factory) for the VFS Kernel Worker. */
  readonly worker?: WorkerSource
  /** Fresh dedicated OPFS Worker for a custom kernel factory. */
  readonly opfsIo?: () => Worker
  /** Optional explicit 32-char lowercase hex machine-id(5) served via `/etc/machine-id`. */
  readonly machineId?: string
  /** Optional explicit IANA timezone identifier served via `/etc/localtime -> /usr/share/zoneinfo/<timezone>`. */
  readonly timezone?: string
  /** Called whenever lifecycle state changes. */
  readonly onStateChange?: SharedFilesystemStateObserver
  /**
   * Explicit Spec §12 mount list replacing the default layout; it must mount `/` first. Its
   * diskfs volumes are issued workspace IDs, each on the backend its catalog row records.
   */
  readonly mounts?: readonly MountSpec[]
  /** Aggregate memory budget shared by every tmpfs mount. */
  readonly filesystemBudget?: FilesystemRuntimeOptions["filesystemBudget"]
  /**
   * Once disposal has ended the kernel's parked waits (workspace and file locks, watch reads),
   * how long the page may hear nothing from the kernel while a request waits on it, final sync
   * included, before its Worker is stopped (default 10,000 ms, at most 2,147,483,647). Each answer
   * and each report of storage progress restarts it. Reports follow finished storage calls, at most
   * one every 100 ms, so the silence can start that much before a slow call. Waits on guest code
   * never count. Writes the kernel had not synced may be lost.
   */
  readonly shutdownTimeoutMs?: number
}

/** `workers.fs` sources that start the runtime's own kernel from a bundle. */
const runtimeKernels = new WeakSet<URL | (() => Worker)>()

/**
 * Marks `source` as starting the runtime's own filesystem kernel rather than an embedder's
 * Worker, so the lanes the runtime posts there stay refundable. Test pages that serve the bundled
 * kernel use it; the package does not export it.
 */
export function runtimeKernelWorker<T extends URL | (() => Worker)>(source: T): T {
  runtimeKernels.add(source)
  return source
}

/** A supplied `workers.fs` source is the embedder's kernel unless marked as the runtime's own. */
export function isEmbedderKernel(source: WorkerSource | undefined): boolean {
  if (source === undefined) return false
  return typeof source === "string" || !runtimeKernels.has(source)
}
