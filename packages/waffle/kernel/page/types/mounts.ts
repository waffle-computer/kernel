/** File systems beside the root, and what a runtime is told about its files. */
import type { BytePath, RootedFilesystem, VolumeId } from "./rooted.ts"

export type MountId = string

export type MountType = "tmpfs" | "diskfs" | "procfs" | "devfs" | "zoneinfofs" | "host" | "bind"

export interface MountInfo {
  readonly id: MountId
  readonly at: Uint8Array
  readonly type: MountType
  readonly readOnly: boolean
  readonly volume?: VolumeId
}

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
      /** A directory of the computer, in Node and Bun on Linux. A runtime can have one at a time, and not at `/`. */
      readonly type: "host"
      readonly hostPath: string
      readonly readOnly?: boolean
      readonly noexec?: boolean
      readonly crossMounts?: boolean
      readonly owner?: { readonly uid: number; readonly gid: number }
    }
  /** The files that `filesystem.name` keeps on the disk. They are always at `/`, and there is one such file system. */
  | { readonly at: BytePath; readonly type: "diskfs" }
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

export interface WorkspaceOwnershipOptions {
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
