import {
  UnsupportedFormatError,
  type OwnerLossReason,
  type StorageErrorDetail,
  type WireVfsError,
} from "../runtime-error.js"
import { isContextKey, type CreatorLane, type LanePortMessage } from "../transport/lane-layout.js"
import type { PipeRing } from "../../core/filesystem.js"
import type { PipeDirection } from "../../core/slot-kind.js"
import type { PipeReservation, PipeSharedHandle } from "../../proc/pipes.js"
import type { ExecSelection, ExecSnapshot } from "../kernel/exec-successor.js"
import type { HoldWorkerLifetime, WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import type { LastRefDrop } from "../kernel/ofd.js"
import type {
  ContextKey,
  BytePath,
  CallerContext,
  ContentVersion,
  ExecutableCwdContext,
  FileIdentity,
  MountInfo,
  RootOptions,
  VfsExecutableProbe,
  PendingFile,
  PendingIdentity,
} from "../types.js"
import type { MountSpec } from "../public/types.js"
import type { WorkspaceBusy } from "../diskfs/workspace-lock.js"
import { Errno, VfsErrnoError, type ErrnoCode } from "../errno.js"
import { type WatchBatchKind } from "../../core/watch-batch-kind.js"
import { objectFreeze } from "../../proc/intrinsics/core.js"
import type { ImageRecord } from "../kernel/image-record.js"
import type { TaskBinding } from "../kernel/task-binding.js"
import type { ReadRectsRequest } from "../shared/read-rects.js"
import type { RuntimeStartupStage } from "../shared/startup-stage.js"
import type { SocketEpollWakeEntry } from "./socket-epoll-bridge.js"

/** Shared backing and its origin, as authenticated by the page. */
export type ServedPipe = PipeSharedHandle & { readonly rootPid?: number | undefined }

/** Borrowed data for one slot. The kernel keeps the only reference for the table. */
export interface InitialPipeMap {
  readonly type: typeof LanePortMessage.MAP_PIPE
  readonly attachGeneration: number
  readonly fd: number
  readonly slotIncarnation: number
  readonly descId: number
  readonly handle: PipeSharedHandle
  readonly ring: PipeRing
  readonly direction: PipeDirection
  readonly fdflags: SharedArrayBuffer | undefined
}

export interface SpawnedLaneReply {
  readonly stagedCwd: string | null | undefined
  readonly initialPipeMaps: readonly InitialPipeMap[] | undefined
  readonly eventNotifySlot?: number | undefined
}

export interface PopulatedExec {
  readonly snapshot: ExecSnapshot | undefined
  readonly initialPipeMaps: readonly InitialPipeMap[] | undefined
}

export const REPLY_SEND_FAILED = "REPLY_SEND_FAILED"

export class ReplySendError extends VfsErrnoError {
  /** The request itself succeeded in the kernel; only its reply was lost. */
  readonly succeeded: boolean

  constructor(message: string, succeeded: boolean) {
    super(Errno.EIO, message)
    this.succeeded = succeeded
  }
}

export { UnsupportedFormatError }

export interface OpfsOffer {
  readonly ownerRuntimeId: number
  readonly leaseId: number
  readonly opfsPort: MessagePort
  readonly opfsControl: MessagePort
}

export interface OpfsLease extends OpfsOffer {
  readonly maxHandles: number
}

/** The kernel reached a startup stage while mounting a workspace during `init`. */
export const STARTUP_STAGE_EVENT = "startup-stage"
export type HostStartupStageNotification =
  | {
      readonly type: typeof STARTUP_STAGE_EVENT
      readonly stage:
        | typeof RuntimeStartupStage.LockWaiting
        | typeof RuntimeStartupStage.LockAcquired
        | typeof RuntimeStartupStage.StorageReady
    }
  | {
      readonly type: typeof STARTUP_STAGE_EVENT
      readonly stage: typeof RuntimeStartupStage.StorageHandoff
      readonly detail: StorageErrorDetail
    }

export const OpfsLeaseEvent = {
  REQUEST: "request-opfs-lease",
  GRANT: "grant-opfs-lease",
  ACCEPT: "accept-opfs-lease",
  REJECT: "reject-opfs-lease",
  COMPLETE_PUBLICATION: "complete-opfs-publication",
} as const

export type PageAnswer =
  | { readonly ok: true; readonly value: unknown; readonly transfer?: never }
  | { readonly ok: true; readonly value: OpfsLease; readonly transfer: [MessagePort, MessagePort] }
  | {
      readonly ok: false
      readonly error: {
        readonly message: string
        readonly errno?: ErrnoCode
        readonly vfsError?: WireVfsError
      }
    }

export interface KernelWorkerMountConfig {
  readonly at: string
  readonly type: MountSpec["type"]
  readonly hostPath?: string
  readonly crossMounts?: boolean
  readonly owner?: { readonly uid: number; readonly gid: number }
  readonly workspace?: string
  /** An issued id from the workspace catalog: refused unless the catalog lists it. */
  readonly catalog?: boolean
  /** Backend of a named volume outside the catalog (or `"memory"` for in-process test disks). */
  readonly backend?: "opfs" | "memory"
  readonly readOnly?: boolean
  readonly maxBytes?: number
  readonly rootMode?: number
  readonly createMountPoint?: boolean
  readonly noexec?: boolean
  readonly nodev?: boolean
  readonly opfs?: OpfsOffer
}

export interface KernelWorkerInitConfig {
  readonly mounts: readonly KernelWorkerMountConfig[]
  readonly ownerRuntimeId?: number
  /**
   * The runtime's boot epoch (`core/control/boot-clock.ts`), in nanoseconds since the Unix
   * epoch: `/proc`, timerfd and the devfs and TTY-table boot stamps count from it. A kernel
   * opened without a runtime counts from its own realm's origin.
   */
  readonly bootEpochNs?: bigint
  readonly onBusy?: WorkspaceBusy
  /**
   * With `WorkspaceBusy.ERROR`, how long a busy workspace lock is awaited before failing, so a
   * reloading page's previous owner can finish releasing it.
   */
  readonly reloadGraceMs?: number
  /**
   * How long each OPFS sync handle open waits for a previous owner's handle on its file to let
   * go, once the workspace lock is held (default `DEFAULT_HANDOFF_TIMEOUT_MS`).
   */
  readonly handoffTimeoutMs?: number
  /** Aggregate tmpfs memory budget in bytes (default 512 MiB). */
  readonly tmpfsBytes?: number
  /**
   * The page's shared-memory budget, which `/proc/meminfo` reports as `MemTotal`. Unset when the
   * platform declares no budget.
   */
  readonly memoryBytes?: number
  /** Resolved per-runtime IANA timezone ID for the virtual `/etc/localtime` fallback symlink. */
  readonly timezone?: string
}

/** Controls only a filesystem that owns its kernel sends. Never sent on a guest lane. */
export interface OwnedKernelControls {
  readonly reservedBytes?: BigUint64Array<SharedArrayBuffer>
  readonly eventNotify?: SharedArrayBuffer
}

/** Private to a filesystem that owns its kernel, which always runs for a runtime. */
export interface OwnedKernelInit extends KernelWorkerInitConfig, OwnedKernelControls {
  readonly bootEpochNs: bigint
}

/** A kernel object the page reaches only through its table handle (Spec §12 proxies). */
export interface RemoteObjectRef {
  readonly handle: number
  /** The object's data members (`volume`, `version`, `size`, `identity`, `root`). */
  readonly props: Readonly<Record<string, RemoteValue>>
  /** An async iterator (`readdir`, `watch`), driven with `next` and `return`. */
  readonly iterator: boolean
}

/** Members of a kernel object whose results the page and the kernel Worker treat specially. */
export const RemoteMethod = objectFreeze({
  FILL_PENDING: "fillPending",
  REPLACE_FILE: "replaceFile",
  REPLACE_CONTENT: "replaceContent",
  STAT_MANY: "statMany",
  ABORT: "abort",
  WATCH: "watch",
  READDIR: "readdir",
  READ: "read",
} as const)

/** These methods take ownership of their second argument on success when it is a FileStage. */
export function consumesFileStage(method: string): boolean {
  return (
    method === RemoteMethod.REPLACE_FILE ||
    method === RemoteMethod.REPLACE_CONTENT ||
    method === RemoteMethod.FILL_PENDING
  )
}

/** The `kind` of a value crossing the kernel boundary. */
export const RemoteValueKind = objectFreeze({
  VALUE: "value",
  REMOTE: "remote",
  READ: "read",
} as const)

/** One value crossing the kernel boundary: plain data, a kernel object, or read bytes. */
export type RemoteValue =
  | { readonly kind: typeof RemoteValueKind.VALUE; readonly value: unknown }
  | { readonly kind: typeof RemoteValueKind.REMOTE; readonly ref: RemoteObjectRef }
  | { readonly kind: typeof RemoteValueKind.READ; readonly bytes: Uint8Array }

/** Marks an argument that names a page-held proxy, resolved back to its kernel object. */
export interface RemoteHandleArg {
  readonly remoteHandle: number
}

/** Replaces a caller-owned read buffer: the kernel reads into its own buffer of this length. */
export interface RemoteReadArg {
  readonly remoteReadLength: number
}

export interface AdmittedGuestLane {
  readonly laneId: number
  readonly contextKey: ContextKey
  readonly sab: SharedArrayBuffer
  readonly doorbellPort: MessagePort
  readonly ownerEpoch: number
  readonly caller: CallerContext
}

/**
 * Messages on a `VIEW_PORT` request's port: the kernel's one answer, then, after `Opened` with a
 * filesystem port, the page's `Revoke` once the view ends.
 */
export const ViewPortMessageKind = objectFreeze({
  /** The view's filesystem port, when the grants named a root. */
  Opened: "view-opened",
  /** The kernel refused the grants. */
  Refused: "view-refused",
  /** Page to kernel: the view ended, so its filesystem view ends too. */
  Revoke: "view-revoke",
} as const)

export type ViewPortReply =
  | { readonly kind: typeof ViewPortMessageKind.Opened; readonly fsPort?: MessagePort }
  | { readonly kind: typeof ViewPortMessageKind.Refused; readonly message: string }

export interface ViewPortRevoke {
  readonly kind: typeof ViewPortMessageKind.Revoke
}

/** The page asks its kernel Worker to hold its lifetime locks, before `init`. */
export interface HoldKernelLifetime extends HoldWorkerLifetime {
  /** The kernel will mount a disk, so it notes the site's OPFS root before its first Web Lock. */
  readonly mountsDisk: boolean
}

/**
 * The kernel Worker's exit lock (exit-lock.ts): `holdExitLock` is answered with an `exit-lock`
 * notification once the Worker holds `name` for its life; `releaseExitLock` lets it go when the
 * page disposes a Worker it keeps. Both name the lock, as every reply does, so a page sharing a
 * Worker with an earlier client acts only on its own lock.
 */
/** The loss the page reports when the kernel Worker's exit lock is gone: exited or taken. */
export const KERNEL_EXITED = "VFS Kernel Worker exited"

export type KernelExitLockMessage =
  | { readonly type: "holdExitLock"; readonly name: string }
  | { readonly type: "releaseExitLock"; readonly name: string }

export interface SocketInstallSpec {
  readonly endpointId: number
  /** The endpoint is a datagram socket; the kernel publishes it in the slot's flags. */
  readonly datagram: boolean
  readonly cloexec: boolean
  readonly nonBlock: boolean
  readonly rights: bigint
}

export interface InstalledSocketFd {
  readonly fd: number
  readonly slotIncarnation: number
}

export interface ReservedSocketSlot {
  readonly reservationId: number
  readonly fd: number
}

/** Result of context-authenticated POSIX AF_UNIX pathname bind (before Page listener commit). */
export interface PosixBoundSocketPath {
  readonly rootIno: number
  readonly mountKey: number
  readonly ino: number
  readonly rollbackId: number
}

/** Result of context-authenticated POSIX AF_UNIX pathname connect resolution. */
export interface PosixSocketKey {
  readonly rootIno: number
  readonly mountKey: number
  readonly ino: number
}

export interface PeerCredentials {
  readonly pid: number
  readonly uid: number
  readonly gid: number
}

export interface LocalBind {
  readonly directory: number
  readonly name: string
  readonly credentials: PeerCredentials
}

export interface RetainTransfer {
  readonly token: string
  readonly source:
    | { readonly context: ProcessContextRef; readonly slots: readonly InstalledSocketFd[] }
    | { readonly handles: readonly string[] }
}

export type CancelTransfer =
  | { readonly token: string; readonly transaction: string }
  | { readonly context: ProcessContextRef; readonly slots: readonly InstalledSocketFd[] }

export interface ReceiveTransfer {
  readonly token: string
  readonly transaction: string
  readonly context?: ProcessContextRef
  readonly capacity: number
  readonly cloexec: boolean
}

export interface ReceivedTransfer {
  readonly slots: readonly InstalledSocketFd[]
  readonly handles: readonly {
    readonly id: string
    readonly readable: boolean
    readonly pipe: boolean
  }[]
}

export interface ProcessContextRef {
  readonly contextKey: ContextKey
  readonly contextIncarnation: bigint
}

export function readProcessContext(value: unknown, contextKey: ContextKey): ProcessContextRef {
  if (
    !value ||
    typeof value !== "object" ||
    !("contextKey" in value) ||
    !isContextKey(value.contextKey) ||
    value.contextKey !== contextKey ||
    !("contextIncarnation" in value) ||
    typeof value.contextIncarnation !== "bigint" ||
    value.contextIncarnation <= 0n
  )
    throw new VfsErrnoError(Errno.EIO, "Invalid filesystem context reply")
  return { contextKey, contextIncarnation: value.contextIncarnation }
}

/** The `type` of every request the page sends the kernel Worker. */
export const KernelRequestType = objectFreeze({
  INIT: "init",
  ADMIT_LANE: "admitLane",
  ATTACH_LANE: "attachLane",
  DETACH_SLEEP_CONTEXT: "detachSleepContext",
  ATTACH_WAKE_LANE: "attachWakeLane",
  ROLLBACK_WAKE_LANE: "rollbackWakeLane",
  INIT_PROCESS_CWD: "initProcessCwd",
  COMMIT_PROCESS_CWD: "commitProcessCwd",
  ROLLBACK_PROCESS_CWD: "rollbackProcessCwd",
  DETACH_LANE: "detachLane",
  SET_TTY_TABLE: "setTtyTable",
  SET_PROCESS_DIRECTORY: "setProcessDirectory",
  EXIT_PROCESS: "exitProcess",
  RETIRE_CONTEXT: "retireContext",
  RESERVE_EXEC: "reserveExec",
  POPULATE_EXEC: "populateExec",
  ATTACH_SPAWNED_LANE: "attachSpawnedLane",
  PUBLISH_PROCESS: "publishProcess",
  PUBLISH_IMAGE: "publishImage",
  ATTACH_AUTHORITY_LANE: "attachAuthorityLane",
  FENCE_SPAWN_LANE: "fenceSpawnLane",
  STAT: "stat",
  READ_FILE: "readFile",
  WRITE_FILE: "writeFile",
  CHMOD: "chmod",
  MKDIR: "mkdir",
  UNLINK: "unlink",
  RMDIR: "rmdir",
  REMOVE: "remove",
  RENAME: "rename",
  LOOKUP: "lookup",
  LIST_FILES: "listFiles",
  READLINK: "readlink",
  RESOLVE_PATH: "resolvePath",
  ACQUIRE_EXECUTABLE_LEASE: "acquireExecutableLease",
  READ_EXECUTABLE_LEASE: "readExecutableLease",
  RELEASE_EXECUTABLE_LEASE: "releaseExecutableLease",
  PROBE_EXECUTABLE: "probeExecutable",
  STAT_FILE_IDENTITY: "statFileIdentity",
  MATCH_FILE_CONTENT: "matchFileContent",
  SYMLINK: "symlink",
  WATCH_OPEN: "watchOpen",
  WATCH_CLOSE: "watchClose",
  BIND_SOCKET_PATH: "bindSocketPath",
  CONNECT_SOCKET_PATH: "connectSocketPath",
  UNBIND_SOCKET_PATH: "unbindSocketPath",
  OPEN_DIR_HANDLE: "openDirHandle",
  CLOSE_DIR_HANDLE: "closeDirHandle",
  OPEN_SOCKET_SCOPE: "openSocketScope",
  SCOPE_BIND_SOCKET: "scopeBindSocket",
  SCOPE_CONNECT_SOCKET: "scopeConnectSocket",
  SCOPE_UNBIND_SOCKET: "scopeUnbindSocket",
  CLOSE_SOCKET_SCOPE: "closeSocketScope",
  SOCKET_CREDENTIALS: "socketCredentials",
  OPEN_TRANSFER_FILE: "openTransferFile",
  CREATE_TRANSFER_MEMFD: "createTransferMemfd",
  RETAIN_TRANSFER_FILE: "retainTransferFile",
  CREATE_TRANSFER_PIPE: "createTransferPipe",
  TRANSFER_PIPE: "transferPipe",
  CANCEL_TRANSFER_PIPE: "cancelTransferPipe",
  BIND_LOCAL_SOCKET: "bindLocalSocket",
  RETAIN_TRANSFER_FDS: "retainTransferFds",
  RELEASE_TRANSFER_FDS: "releaseTransferFds",
  INSTALL_RECEIVED_FDS: "installReceivedFds",
  CANCEL_RECEIVED_FDS: "cancelReceivedFds",
  READ_TRANSFER_FILE: "readTransferFile",
  CLOSE_TRANSFER_HANDLE: "closeTransferHandle",
  GET_PROCESS_CONTEXT: "getProcessContext",
  INSTALL_SOCKET_FDS: "installSocketFds",
  RESERVE_SOCKET_SLOT: "reserveSocketSlot",
  COMMIT_SOCKET_SLOT: "commitSocketSlot",
  CANCEL_SOCKET_SLOT: "cancelSocketSlot",
  CANCEL_WORKER_SOCKET_RESERVATIONS: "cancelWorkerSocketReservations",
  BIND_PROCESS_SOCKET_PATH: "bindProcessSocketPath",
  COMMIT_SOCKET_PATH: "commitSocketPath",
  ROLLBACK_SOCKET_PATH: "rollbackSocketPath",
  CONNECT_PROCESS_SOCKET_PATH: "connectProcessSocketPath",
  REGISTER_PIN_TABLE: "registerPinTable",
  UNREGISTER_PIN_TABLE: "unregisterPinTable",
  SYNC: "sync",
  DRAIN: "drain",
  ROOT_OPEN: "rootOpen",
  OBJECT_CALL: "objectCall",
  OBJECT_RELEASE: "objectRelease",
  MOUNT_LIST: "mountList",
  RECONCILE: "reconcile",
  MOUNT_ADD: "mountAdd",
  MOUNT_BIND: "mountBind",
  MOUNT_REMOVE: "mountRemove",
  VIEW_PORT: "viewPort",
  END_PARKED_WAITS: "endParkedWaits",
  PARK_STORAGE: "parkStorage",
  REATTACH_STORAGE: "reattachStorage",
  CHECK_STORAGE: "checkStorage",
  SERVE_KERNEL_ENDPOINTS: "serveKernelEndpoints",
  ANSWER_PAGE_REQUEST: "answerPageRequest",
  DETACH_PRODUCER_MEMORY: "detachProducerMemory",
  OPEN_READ_FILE_HANDLE: "openReadFileHandle",
  RETAIN_READ_FILE_HANDLE: "retainReadFileHandle",
  CLOSE_READ_FILE_HANDLE: "closeReadFileHandle",
  READ_RECTS: "readRects",
  OPEN_READ_RECTS_PORT: "openReadRectsPort",
  REGISTER_LAZY_PATHS: "registerLazyPaths",
  MARK_LAZY_PATHS_MATERIALIZED: "markLazyPathsMaterialized",
  UNREGISTER_LAZY_PATHS: "unregisterLazyPaths",
  CANCEL_EXECUTABLE_REQUEST: "cancelExecutableRequest",
  SOCKET_EPOLL_WAKE: "socketEpollWake",
  NOTIFY_EPOLL_SIGNAL: "notifyEpollSignal",
  NOTIFY_EPOLL_TTY: "notifyEpollTty",
  DISPOSE: "dispose",
} as const)

export interface TransferPipe {
  readonly read: string
  readonly write: string
}

export interface CreateTransferMemfd {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly name?: string
}

export type TransferPipeIO = { readonly id: string; readonly token: string } & (
  | { readonly length: number }
  | { readonly data: Uint8Array<ArrayBuffer> }
)

export interface SocketTransferBridge {
  retainTransferFile(params: string, closed: (handle: number) => void): Promise<number>
  closeReadFileHandle(handle: number): Promise<void>
  createTransferPipe(): Promise<TransferPipe>
  transferPipe(params: TransferPipeIO): Promise<Uint8Array | number>
  cancelTransferPipe(params: Pick<TransferPipeIO, "id" | "token">): Promise<void>
  socketCredentials(params: ProcessContextRef): Promise<PeerCredentials>
  openTransferFile(params: LocalBind): Promise<string>
  createTransferMemfd(params: CreateTransferMemfd): Promise<string>
  bindLocalSocket(params: LocalBind): Promise<PosixBoundSocketPath>
  retainTransferFds(params: RetainTransfer): Promise<void>
  releaseTransferFds(params: string): Promise<void>
  installReceivedFds(params: ReceiveTransfer): Promise<ReceivedTransfer>
  cancelReceivedFds(params: CancelTransfer): Promise<void>
  readTransferFile(params: {
    readonly id: string
    readonly offset: bigint
    readonly length: number
  }): Promise<Uint8Array>
  closeTransferHandle(params: string): Promise<void>
}

export interface WakeLaneKey {
  readonly contextKey: ContextKey
  readonly expectedIncarnation: bigint
  readonly wakeEpoch: number
  readonly laneId: number
}

export interface WakeLaneRequest extends WakeLaneKey {
  readonly sab: SharedArrayBuffer
  readonly slotTable: SharedArrayBuffer
  readonly doorbellPort: MessagePort
  readonly park?: SharedArrayBuffer | undefined
  readonly rootPid?: number | undefined
  readonly generation: number
}

export type KernelWorkerRequest =
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.DETACH_SLEEP_CONTEXT
      readonly contextKey: ContextKey
      readonly laneId: number
    }
  | (WakeLaneRequest & {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_WAKE_LANE
    })
  | (WakeLaneKey & {
      readonly id: number
      readonly type: typeof KernelRequestType.ROLLBACK_WAKE_LANE
    })
  | {
      readonly type: typeof KernelRequestType.RETAIN_TRANSFER_FILE
      readonly id: number
      readonly params: string
    }
  | {
      readonly type: typeof KernelRequestType.CREATE_TRANSFER_PIPE
      readonly id: number
      readonly params: import("../../proc/pipes.js").PipeSharedHandle
    }
  | {
      readonly type: typeof KernelRequestType.TRANSFER_PIPE
      readonly id: number
      readonly params: TransferPipeIO
    }
  | {
      readonly type: typeof KernelRequestType.CANCEL_TRANSFER_PIPE
      readonly id: number
      readonly params: Pick<TransferPipeIO, "id" | "token">
    }
  | {
      readonly type: typeof KernelRequestType.OPEN_TRANSFER_FILE
      readonly id: number
      readonly params: LocalBind
    }
  | {
      readonly type: typeof KernelRequestType.CREATE_TRANSFER_MEMFD
      readonly id: number
      readonly params: CreateTransferMemfd
    }
  | {
      readonly type: typeof KernelRequestType.SOCKET_CREDENTIALS
      readonly id: number
      readonly params: ProcessContextRef
    }
  | {
      readonly type: typeof KernelRequestType.BIND_LOCAL_SOCKET
      readonly id: number
      readonly params: LocalBind
    }
  | {
      readonly type: typeof KernelRequestType.RETAIN_TRANSFER_FDS
      readonly id: number
      readonly params: RetainTransfer
    }
  | {
      readonly type: typeof KernelRequestType.RELEASE_TRANSFER_FDS
      readonly id: number
      readonly params: string
    }
  | {
      readonly type: typeof KernelRequestType.INSTALL_RECEIVED_FDS
      readonly id: number
      readonly params: ReceiveTransfer
    }
  | {
      readonly type: typeof KernelRequestType.CANCEL_RECEIVED_FDS
      readonly id: number
      readonly params: CancelTransfer
    }
  | {
      readonly type: typeof KernelRequestType.READ_TRANSFER_FILE
      readonly id: number
      readonly params: { readonly id: string; readonly offset: bigint; readonly length: number }
    }
  | {
      readonly type: typeof KernelRequestType.CLOSE_TRANSFER_HANDLE
      readonly id: number
      readonly params: string
    }
  | {
      /** The page serves the pipes it attached: lanes may hand the kernel their rings from now. */
      readonly id: number
      readonly type: typeof KernelRequestType.SERVE_KERNEL_ENDPOINTS
    }
  | {
      /**
       * The page's one answer to the kernel's request `request` (an OPFS lease, a pipe ring's `REQUEST` or
       * `CREATE`, or a cell's `REQUEST`). It comes as a request of its own, not on a one-shot
       * reply port: Firefox fails to deliver a `SharedArrayBuffer` posted on a port its sender
       * closes in the same task.
       */
      readonly id: number
      readonly type: typeof KernelRequestType.ANSWER_PAGE_REQUEST
      readonly request: number
      readonly answer: PageAnswer
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.INIT
      /** A public kernel's config, or the owning filesystem's with its private controls. */
      readonly config: KernelWorkerInitConfig & OwnedKernelControls
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ADMIT_LANE
      readonly contextKey: ContextKey
      readonly caller?: CallerContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_LANE
      readonly rootPid?: number | undefined
      readonly creator?: CreatorLane
      readonly laneId: number
      readonly contextKey: ContextKey
      readonly sab: SharedArrayBuffer
      readonly doorbellPort: MessagePort
      readonly caller?: CallerContext
      readonly generation?: number
      readonly slotTable?: SharedArrayBuffer
      readonly park?: SharedArrayBuffer
      readonly retiresChildContextKey?: ContextKey
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.INIT_PROCESS_CWD
      readonly contextKey: ContextKey
      readonly caller?: CallerContext
      readonly cwd: string
      /** The image of the program the root runs, applied when the adoption commits. */
      readonly image?: ImageRecord
      /** The owner task a booted root runs for, applied when the adoption commits. */
      readonly task?: TaskBinding
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.COMMIT_PROCESS_CWD
      readonly txId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ROLLBACK_PROCESS_CWD
      readonly txId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.DETACH_LANE
      readonly laneId: number
      readonly releasePin?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SET_TTY_TABLE
      readonly contextKey: ContextKey
      readonly buffer: SharedArrayBuffer | null
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SOCKET_EPOLL_WAKE
      readonly entries: readonly SocketEpollWakeEntry[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.NOTIFY_EPOLL_SIGNAL
      readonly root: number
      readonly pid: number
      readonly signal: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.NOTIFY_EPOLL_TTY
      readonly root: number
      readonly slot: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RETIRE_CONTEXT
      readonly contextKey: ContextKey
      readonly successor: ContextKey
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.EXIT_PROCESS
      readonly contextKey: ContextKey
      readonly retiresChildContextKey?: ContextKey
      /** Keep producer `MAP_SHARED` memory attached until `DETACH_PRODUCER_MEMORY` after physical stop. */
      readonly keepProducerMemory?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.DETACH_PRODUCER_MEMORY
      readonly contextKey: ContextKey
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OPEN_READ_FILE_HANDLE
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RETAIN_READ_FILE_HANDLE
      readonly contextKey: ContextKey
      readonly fd: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CLOSE_READ_FILE_HANDLE
      readonly handle: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.READ_RECTS
      readonly request: ReadRectsRequest
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OPEN_READ_RECTS_PORT
      readonly port: MessagePort
    }
  /** The page reserves a same-task record, attaches its lane, then requests the snapshot. */
  | (ExecSelection & {
      readonly id: number
      readonly type: typeof KernelRequestType.RESERVE_EXEC
      readonly sourceContextKey: ContextKey
      readonly childContextKey: ContextKey
      readonly image?: ImageRecord
    })
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.POPULATE_EXEC
      readonly laneId: number
      readonly contextKey: ContextKey
    }
  /**
   * Attach a spawned lane: `adopt` the pending record a spawn or exec staged, or `create` one for
   * a spawned child whose context has never been used.
   */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_SPAWNED_LANE
      readonly rootPid?: number | undefined
      readonly laneId: number
      readonly contextKey: ContextKey
      readonly sab: SharedArrayBuffer
      readonly doorbellPort: MessagePort
      readonly mode: "adopt" | "create"
      readonly sourceContextKey: ContextKey
      /** Only a newly created spawn record takes a task here. */
      readonly task?: TaskBinding
      /** The program a `create` record runs; absent, it keeps the source's. */
      readonly image?: ImageRecord
      readonly parentCaller: CallerContext
      readonly generation?: number
      readonly slotTable?: SharedArrayBuffer
      readonly park?: SharedArrayBuffer
      readonly retiresChildContextKey?: ContextKey
      readonly cwd?: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.PUBLISH_PROCESS
      readonly contextKey: ContextKey
    }
  /** Map a process root's directory read-only for `/proc`, or drop it with `null`. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SET_PROCESS_DIRECTORY
      readonly root: number
      readonly directory: SharedArrayBuffer | null
    }
  /** The page resolved a context's image: the argv it runs and the file it leased. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.PUBLISH_IMAGE
      readonly contextKey: ContextKey
      readonly argv: readonly string[]
      readonly exePath?: string
    }
  /** Admit the process owner's authority lane; its id tags the records it clones. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ATTACH_AUTHORITY_LANE
      readonly laneId: number
      readonly sab: SharedArrayBuffer
      readonly doorbellPort?: MessagePort
    }
  /** Seal an authority lane, join its in-flight request, then reap its pending records. */
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.FENCE_SPAWN_LANE
      readonly laneId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.STAT
      readonly path: string
      readonly follow?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.READ_FILE
      readonly path: string
      readonly maxBytes?: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.WRITE_FILE
      /** Create the installer marker and its parent directories only on supported mounts. */
      readonly programMarker?: true
      readonly path: string
      readonly bytes: Uint8Array
      readonly durable?: boolean
      readonly exclusive?: boolean
      readonly mode?: number
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CHMOD
      readonly path: string
      readonly mode: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MKDIR
      readonly path: string
      readonly recursive?: boolean
      readonly mode?: number
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.UNLINK; readonly path: string }
  | { readonly id: number; readonly type: typeof KernelRequestType.RMDIR; readonly path: string }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.REMOVE
      readonly path: string
      readonly recursive?: boolean
      readonly ifContent?: Uint8Array
      readonly ifIdentity?: FileIdentity
      readonly ifContentVersion?: ContentVersion
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RENAME
      readonly from: string
      readonly to: string
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.LOOKUP; readonly path: string }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.LIST_FILES
      readonly path: string
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.READLINK; readonly path: string }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RESOLVE_PATH
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ACQUIRE_EXECUTABLE_LEASE
      readonly path: string
      readonly cwd?: ExecutableCwdContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.READ_EXECUTABLE_LEASE
      readonly leaseId: number
      readonly maxBytes: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RELEASE_EXECUTABLE_LEASE
      readonly leaseId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.PROBE_EXECUTABLE
      readonly path: string
      readonly cwd?: ExecutableCwdContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.STAT_FILE_IDENTITY
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MATCH_FILE_CONTENT
      readonly path: string
      readonly expected: Uint8Array
      readonly ifRevisions?: readonly {
        readonly fileIdentity: FileIdentity
        readonly contentVersion?: ContentVersion
      }[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SYMLINK
      readonly target: string
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.WATCH_OPEN
      readonly path: string
      readonly recursive?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.WATCH_CLOSE
      readonly watchId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.BIND_SOCKET_PATH
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CONNECT_SOCKET_PATH
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.UNBIND_SOCKET_PATH
      readonly path: string
      readonly expectedIno?: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OPEN_DIR_HANDLE
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CLOSE_DIR_HANDLE
      readonly handle: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OPEN_SOCKET_SCOPE
      readonly contextKey: ContextKey
      readonly dirHandle: number
      readonly caller: CallerContext
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SCOPE_BIND_SOCKET
      readonly scopeId: number
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SCOPE_CONNECT_SOCKET
      readonly scopeId: number
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.SCOPE_UNBIND_SOCKET
      readonly scopeId: number
      readonly bindingId: number
      readonly unlink: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CLOSE_SOCKET_SCOPE
      readonly scopeId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.GET_PROCESS_CONTEXT
      readonly contextKey: ContextKey
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.INSTALL_SOCKET_FDS
      readonly contextKey: ContextKey
      readonly contextIncarnation: bigint
      readonly ownerToken: number
      readonly endpoints: readonly SocketInstallSpec[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RESERVE_SOCKET_SLOT
      readonly contextKey: ContextKey
      readonly contextIncarnation: bigint
      readonly ownerToken: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.COMMIT_SOCKET_SLOT
      readonly reservationId: number
      readonly endpointId: number
      readonly datagram: boolean
      readonly cloexec: boolean
      readonly nonBlock: boolean
      readonly rights: bigint
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CANCEL_SOCKET_SLOT
      readonly reservationId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CANCEL_WORKER_SOCKET_RESERVATIONS
      readonly ownerToken: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.BIND_PROCESS_SOCKET_PATH
      readonly contextKey: ContextKey
      readonly contextIncarnation: bigint
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.COMMIT_SOCKET_PATH
      readonly rollbackId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ROLLBACK_SOCKET_PATH
      readonly rollbackId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CONNECT_PROCESS_SOCKET_PATH
      readonly contextKey: ContextKey
      readonly contextIncarnation: bigint
      readonly path: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.REGISTER_PIN_TABLE
      readonly tableId: number
      readonly sab: SharedArrayBuffer
      /** The router's one-word drop sequence the kernel publishes into (`SocketDropSequence`). */
      readonly drops: SharedArrayBuffer
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.UNREGISTER_PIN_TABLE
      readonly tableId: number
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.SYNC }
  | { readonly id: number; readonly type: typeof KernelRequestType.DRAIN }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.ROOT_OPEN
      readonly path: BytePath
      readonly options?: RootOptions
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OBJECT_CALL
      readonly handle: number
      readonly method: string
      readonly args: readonly unknown[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.OBJECT_RELEASE
      readonly handle: number
    }
  | { readonly id: number; readonly type: typeof KernelRequestType.MOUNT_LIST }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.RECONCILE
      readonly volume: string
      readonly operation: string
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MOUNT_ADD
      readonly spec: MountSpec
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MOUNT_BIND
      readonly source: number
      readonly at: BytePath
      readonly readOnly: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MOUNT_REMOVE
      readonly mountId: string
      readonly detach?: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.VIEW_PORT
      readonly port: MessagePort
      readonly root?: number
      readonly writable: boolean
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.REGISTER_LAZY_PATHS
      readonly registrationId: number
      readonly prefixes: readonly string[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.MARK_LAZY_PATHS_MATERIALIZED
      readonly registrationId: number
      readonly prefixes?: readonly string[]
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.UNREGISTER_LAZY_PATHS
      readonly registrationId: number
    }
  | {
      readonly id: number
      readonly type: typeof KernelRequestType.CANCEL_EXECUTABLE_REQUEST
      readonly requestId: number
    }
  /**
   * Never joined: ends every wait that only another owner or a change could end, workspace lock
   * waits and parked watch reads, then answers. Disposal sends it first.
   */
  | { readonly id: number; readonly type: typeof KernelRequestType.END_PARKED_WAITS }
  /**
   * Let go of every OPFS volume, or none, while processes stay in memory: answers `true` once
   * parked, `false` when the park stopped before any volume detached and nothing changed.
   */
  | { readonly id: number; readonly type: typeof KernelRequestType.PARK_STORAGE }
  /**
   * Take parked storage back and resume in place, or fail with `OWNER_LOST` after an owner-lost
   * notification with its reason. Cancels a park that has not detached yet.
   */
  | { readonly id: number; readonly type: typeof KernelRequestType.REATTACH_STORAGE }
  /**
   * Read whether every OPFS volume's storage is still its own. A volume that cannot tell, as while
   * parked, says nothing. One whose storage is gone fails this request and notifies `owner-lost`.
   */
  | { readonly id: number; readonly type: typeof KernelRequestType.CHECK_STORAGE }
  | { readonly id: number; readonly type: typeof KernelRequestType.DISPOSE }

/** The kernel requests whose `type` is one of `T`. */
export type KernelRequestOf<T extends KernelWorkerRequest["type"]> = Extract<
  KernelWorkerRequest,
  { readonly type: T }
>

/**
 * A guard for one owner's subset of kernel requests, so each owner's dispatch switch covers
 * exactly its own requests and the dispatcher narrows what remains by exclusion.
 */
export function kernelRequestGuard<T extends KernelWorkerRequest["type"]>(
  types: readonly T[],
): (req: KernelWorkerRequest) => req is KernelRequestOf<T> {
  const members: ReadonlySet<string> = new Set(types)
  return (req): req is KernelRequestOf<T> => members.has(req.type)
}

/**
 * `init`'s answer. `rootBackend`: where the diskfs root at `/` is stored, which the catalog may
 * choose over the requested storage; absent without a diskfs root.
 */
export interface KernelWorkerInitResult {
  readonly value: { readonly rootBackend?: "opfs" | "memory" }
  readonly mounts: readonly MountInfo[]
}

export interface HostWatchNotification {
  readonly type: "watch-event"
  readonly watchId: number
  readonly kind: WatchBatchKind
  readonly events: readonly {
    readonly type: "change" | "rename"
    readonly name: string | null
  }[]
}

/**
 * The kernel lost its authority: a storage Worker died, a volume's storage was cleared, or a
 * parked runtime could not take its workspaces back. The page fences the runtime as for a kernel
 * Worker crash.
 */
interface HostOwnerLostNotification {
  readonly type: "owner-lost"
  readonly message: string
  /** Why authority was lost; absent for a fault. */
  readonly reason?: OwnerLossReason
  /** Set when the loss is the named exit lock being taken from the Worker. */
  readonly exitLock?: string
}

/** The Worker holds exit lock `name` for its life, or (`held: false`) could not take it. */
interface HostExitLockNotification {
  readonly type: "exit-lock"
  readonly name: string
  readonly held: boolean
}

interface HostLastFdClosedNotification {
  readonly type: "last-fd-closed"
  readonly drop: LastRefDrop
  /** The drop's number in `SocketDropSequence`, published before this event posts. */
  readonly sequence: number
}

interface HostLastRefDropNotification {
  readonly type: "last-ref-drop"
  readonly drop: LastRefDrop
  /** The drop's number in `SocketDropSequence`, published before this event posts. */
  readonly sequence: number
}

/** The notifications the kernel sends the page about the pipe rings it holds. */
export const PipeRingEventType = objectFreeze({
  REQUEST: "pipe-ring-request",
  RELEASE_END: "pipe-ring-release-end",
  RELEASED: "pipe-ring-released",
  FAULT: "pipe-ring-fault",
  CREATE: "pipe-ring-create",
} as const)
type PipeRingEventType = (typeof PipeRingEventType)[keyof typeof PipeRingEventType]

/**
 * The kernel needs the shared state of pipe `pipeId`, whose ring it holds for a lane, to relay a
 * transfer or release a reference. The page answers the `PipeSharedHandle`, once the pipe's notice
 * from the root of fs context `installer`, which installed the end, arrived, or `undefined` when it
 * no longer serves the pipe, as `ANSWER_PAGE_REQUEST` for `request`, and keeps the pipe's buffers
 * until `RELEASED` or the kernel's proven stop. It answers an error for a pipe it serves to another
 * root, since that pipe's references are still real.
 */
interface HostPipeRingRequestNotification {
  readonly type: typeof PipeRingEventType.REQUEST
  readonly pipeId: string
  readonly installer: number
  readonly request: number
}

/**
 * The kernel releases the reference `reservation` names on a pipe it does not map. The page releases
 * it once the pipe's notice arrived, as for `REQUEST`, and answers `true`, or `undefined` when it no
 * longer serves the pipe, as `ANSWER_PAGE_REQUEST` for `request`.
 */
interface HostPipeRingReleaseEndNotification {
  readonly type: typeof PipeRingEventType.RELEASE_END
  readonly reservation: PipeReservation
  readonly installer: number
  readonly request: number
}

/** Lane incarnation to which the VFS kernel offered a direct `MAP_PIPE` handle. */
export interface KernelPipeRecipient {
  readonly pid: number
  readonly laneId: number
  readonly attachGeneration: number
}

/** The kernel no longer maps pipe `pipeId`. */
interface HostPipeRingReleasedNotification {
  readonly type: typeof PipeRingEventType.RELEASED
  readonly pipeId: string
  /** All lanes that received a `MAP_PIPE` handle while this mapping lived; empty when none did. */
  readonly recipients?: readonly KernelPipeRecipient[]
}

/**
 * The kernel needs a new FIFO pipe for an opener in fs context `opener`. The page creates it under
 * the kernel FIFO holder row of that context's root, charges it to the root's process directory,
 * and answers its `PipeSharedHandle`, or `undefined` when the root is not adopted, as
 * `ANSWER_PAGE_REQUEST` for `request`. The
 * kernel maps the pipe from then until `RELEASED`.
 */
interface HostPipeRingCreateNotification {
  readonly type: typeof PipeRingEventType.CREATE
  readonly opener: number
  readonly request: number
}

/** The kernel could not release a pipe ring reference it holds; the page reports it. */
interface HostPipeRingFaultNotification {
  readonly type: typeof PipeRingEventType.FAULT
  readonly message: string
  /** The process whose reference it is; none for a reference of the kernel's own. */
  readonly pid?: number | undefined
}

/** The notifications the kernel sends the page about the description cells it relays. */
export const CellEventType = objectFreeze({
  REQUEST: "cell-request",
  RELEASED: "cell-released",
} as const)
type CellEventType = (typeof CellEventType)[keyof typeof CellEventType]

/**
 * The kernel needs cell `cellId` to relay an operation on a description. The page
 * answers the cell once a lane has posted it, or `undefined` once nothing will, as
 * `ANSWER_PAGE_REQUEST` for `request`.
 */
interface HostCellRequestNotification {
  readonly type: typeof CellEventType.REQUEST
  readonly cellId: string
  /** The fs context that installed the description, whose lane posted the cell. */
  readonly installer: number
  readonly request: number
}

/** The description that installed `cellId` is gone: the page drops the cell. */
interface HostCellReleasedNotification {
  readonly type: typeof CellEventType.RELEASED
  readonly cellId: string
}

/** The notifications the kernel sends the page about the terminal endpoints it holds. */
export const TerminalEventType = objectFreeze({
  RELEASED: "terminal-released",
} as const)
type TerminalEventType = (typeof TerminalEventType)[keyof typeof TerminalEventType]

/**
 * The process's last slot of terminal endpoint `endpointId` closed in a lane that did not release
 * its hold: the page has the process owner release the hold it keeps for the epoch of fs context
 * `installer`, whose lane installed the endpoint. Once that epoch ended, nothing is left to release.
 */
interface HostTerminalReleasedNotification {
  readonly type: typeof TerminalEventType.RELEASED
  readonly endpointId: number
  readonly installer: number
}

/** Notifications the kernel sends the page for `MAP_SHARED` producer memory attachment. */
export const ProducerMemoryEventType = objectFreeze({
  REQUEST: "producer-memory-request",
  DETACHED: "producer-memory-detached",
} as const)
type ProducerMemoryEventType =
  (typeof ProducerMemoryEventType)[keyof typeof ProducerMemoryEventType]

interface HostProducerMemoryRequestNotification {
  readonly type: typeof ProducerMemoryEventType.REQUEST
  readonly contextKey: ContextKey
  readonly request: number
}

interface HostProducerMemoryDetachedNotification {
  readonly type: typeof ProducerMemoryEventType.DETACHED
  readonly contextKey: ContextKey
  readonly attachSeq: number
}

/** Notifications the kernel sends the page to commit or delete `signalfd` masks in `ProcessOwner`. */
export const SignalfdEventType = objectFreeze({
  SET_MASK: "signalfd-set-mask",
  DELETE_MASK: "signalfd-delete-mask",
  WATCH_SIGNAL: "epoll-watch-signal",
  WATCH_TTY: "epoll-watch-tty",
} as const)
type SignalfdEventType = (typeof SignalfdEventType)[keyof typeof SignalfdEventType]

interface HostSignalfdSetMaskNotification {
  readonly type: typeof SignalfdEventType.SET_MASK
  readonly ofdId: bigint
  readonly mask: bigint
  readonly request: number
}

interface HostSignalfdDeleteMaskNotification {
  readonly type: typeof SignalfdEventType.DELETE_MASK
  readonly ofdId: bigint
}

interface HostEpollWatchSignalNotification {
  readonly type: typeof SignalfdEventType.WATCH_SIGNAL
  readonly pid: number
  readonly watching: boolean
  readonly request?: number
}

interface HostEpollWatchTtyNotification {
  readonly type: typeof SignalfdEventType.WATCH_TTY
  readonly watching: boolean
  readonly request?: number
}

/** Notifications the kernel sends the page for lazy socket-epoll slab watch/unwatch. */
export const SocketEpollEventType = objectFreeze({
  WATCH: "socket-epoll-watch",
  UNWATCH: "socket-epoll-unwatch",
} as const)
type SocketEpollEventType = (typeof SocketEpollEventType)[keyof typeof SocketEpollEventType]

interface HostSocketEpollWatchNotification {
  readonly type: typeof SocketEpollEventType.WATCH
  readonly endpointId: number
  readonly slotIndex: number
  readonly needsSlab: boolean
  readonly request: number
}

interface HostSocketEpollUnwatchNotification {
  readonly type: typeof SocketEpollEventType.UNWATCH
  readonly endpointId: number
  readonly slotIndex: number
  readonly request: number
}

/** Watch notification for a lane parked on `directory.wake` with `WORD_WATCH_KICK_ARMED`. */
interface HostWatchWakeNotification {
  readonly type: "watch-wake"
  readonly laneId: number
}

/** Notifications the kernel sends the page for lazy path materialization and cancellation. */
export const LazyPathEventType = objectFreeze({
  MATERIALIZE: "lazy-path-materialize",
  PENDING: "pending-content",
  FILLED: "content-filled",
  CANCEL: "lazy-path-cancel",
} as const)
type LazyPathEventType = (typeof LazyPathEventType)[keyof typeof LazyPathEventType]

interface HostLazyPathMaterializeNotification {
  readonly type: typeof LazyPathEventType.MATERIALIZE
  readonly request: number
  readonly registrationId: number
  readonly path: string
}

interface HostLazyPathCancelNotification {
  readonly type: typeof LazyPathEventType.CANCEL
  readonly request: number
}

/** Unsolicited kernel-to-page messages. */
export type KernelWorkerNotification =
  | {
      readonly type: typeof OpfsLeaseEvent.GRANT
      readonly request: number
      readonly leaseId: number
    }
  | { readonly type: typeof OpfsLeaseEvent.REQUEST; readonly request: number }
  | { readonly type: typeof OpfsLeaseEvent.ACCEPT; readonly leaseId: number }
  | { readonly type: typeof OpfsLeaseEvent.REJECT; readonly leaseId: number }
  | {
      readonly type: typeof OpfsLeaseEvent.COMPLETE_PUBLICATION
      readonly request: number
      readonly workspace: string
    }
  | WorkerLifetimeReply
  | HostStartupStageNotification
  | HostWatchNotification
  | HostOwnerLostNotification
  | HostExitLockNotification
  | HostLastFdClosedNotification
  | HostLastRefDropNotification
  | HostPipeRingRequestNotification
  | HostPipeRingReleaseEndNotification
  | HostPipeRingReleasedNotification
  | HostPipeRingFaultNotification
  | HostPipeRingCreateNotification
  | HostCellRequestNotification
  | HostCellReleasedNotification
  | HostTerminalReleasedNotification
  | HostProducerMemoryRequestNotification
  | HostProducerMemoryDetachedNotification
  | HostSignalfdSetMaskNotification
  | HostSignalfdDeleteMaskNotification
  | HostEpollWatchSignalNotification
  | HostEpollWatchTtyNotification
  | HostSocketEpollWatchNotification
  | HostSocketEpollUnwatchNotification
  | HostWatchWakeNotification
  | {
      readonly type: typeof LazyPathEventType.PENDING
      readonly request: number
      readonly file: PendingFile
    }
  | { readonly type: typeof LazyPathEventType.FILLED; readonly file: PendingIdentity }
  | HostLazyPathMaterializeNotification
  | HostLazyPathCancelNotification

/** A notification about the pipe rings the kernel holds. */
export type PipeRingEvent = Extract<KernelWorkerNotification, { readonly type: PipeRingEventType }>

const PIPE_RING_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(PipeRingEventType))

export function isPipeRingEvent(data: KernelWorkerNotification): data is PipeRingEvent {
  return PIPE_RING_EVENT_TYPES.has(data.type)
}

/** A notification about the description cells the kernel relays. */
export type CellEvent = Extract<KernelWorkerNotification, { readonly type: CellEventType }>

const CELL_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(CellEventType))

export function isCellEvent(data: KernelWorkerNotification): data is CellEvent {
  return CELL_EVENT_TYPES.has(data.type)
}

/** A notification about the terminal endpoints the kernel holds. */
export type TerminalEvent = Extract<KernelWorkerNotification, { readonly type: TerminalEventType }>

const TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(TerminalEventType))

export function isTerminalEvent(data: KernelWorkerNotification): data is TerminalEvent {
  return TERMINAL_EVENT_TYPES.has(data.type)
}

/** A notification about `MAP_SHARED` producer `WebAssembly.Memory` attachment. */
export type ProducerMemoryEvent = Extract<
  KernelWorkerNotification,
  { readonly type: ProducerMemoryEventType }
>

const PRODUCER_MEMORY_EVENT_TYPES: ReadonlySet<string> = new Set(
  Object.values(ProducerMemoryEventType),
)

export function isProducerMemoryEvent(data: KernelWorkerNotification): data is ProducerMemoryEvent {
  return PRODUCER_MEMORY_EVENT_TYPES.has(data.type)
}

/** A notification synchronizing `signalfd` masks with `ProcessOwner`. */
export type SignalfdEvent = Extract<KernelWorkerNotification, { readonly type: SignalfdEventType }>

const SIGNALFD_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(SignalfdEventType))

export function isSignalfdEvent(data: KernelWorkerNotification): data is SignalfdEvent {
  return SIGNALFD_EVENT_TYPES.has(data.type)
}

/** A notification for trusted reverse socket-epoll slab watch/unwatch on the page. */
export type SocketEpollEvent = Extract<
  KernelWorkerNotification,
  { readonly type: SocketEpollEventType }
>

const SOCKET_EPOLL_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(SocketEpollEventType))

export function isSocketEpollEvent(data: KernelWorkerNotification): data is SocketEpollEvent {
  return SOCKET_EPOLL_EVENT_TYPES.has(data.type)
}

/** A notification for lazy path materialization or per-waiter cancellation. */
export type LazyPathEvent = Extract<KernelWorkerNotification, { readonly type: LazyPathEventType }>

const LAZY_PATH_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(LazyPathEventType))

export function isLazyPathEvent(data: KernelWorkerNotification): data is LazyPathEvent {
  return LAZY_PATH_EVENT_TYPES.has(data.type)
}
/** Posts one notification to the page, moving `transfer` with it. */
export type KernelEventSink = (msg: KernelWorkerNotification, transfer?: Transferable[]) => void

export type KernelWorkerResponse =
  | {
      readonly id: number
      readonly ok: true
      readonly result?: unknown
      /** Another part or a terminal reply follows under this request ID. */
      readonly more?: true
    }
  | {
      readonly id: number
      readonly ok: false
      readonly errno?: number
      readonly code?: string
      readonly vfsError?: WireVfsError
      /** The requested unmount removed a mount before reporting its error. */
      readonly mountTableChanged?: true
      /** With `REPLY_SEND_FAILED`: the request succeeded, and only its reply was lost. */
      readonly succeeded?: true
      readonly message: string
    }

/** Canonical name of an absolute path, walked without following its final symlink. */
export type HostResolvedPath = { readonly path: string } & (
  | { readonly kind: "file" | "dir" | "socket" | "fifo" }
  | { readonly kind: "symlink"; readonly target: string }
)

/** Unpinned executable probe result evaluated for the guest principal (`1000:1000`). */
export interface HostExecutableProbe extends Omit<VfsExecutableProbe, "size"> {
  readonly size: number
}

/** Pinned executable lease reply held in the VFS kernel until released. */
export interface HostAcquiredExecutableLease extends HostExecutableProbe {
  readonly leaseId: number
}

export interface HostFileIdentityRevision {
  readonly fileIdentity: FileIdentity
  readonly contentVersion: ContentVersion
}

export interface HostWriteFileResult {
  readonly durable: boolean
  readonly file?: FileIdentity
  readonly contentVersion?: ContentVersion
}

export type FileMatchResult =
  | {
      readonly matched: true
      readonly file: FileIdentity
      readonly contentVersion: ContentVersion
    }
  | { readonly matched: false }

interface EntryStat {
  ino: number
  mtime: number
  ctime: number
}

type LeafEntry = EntryStat &
  ({ kind: "file" } | { kind: "socket" } | { kind: "fifo" } | { kind: "symlink"; target: string })

export type EntryMetadata = LeafEntry | (EntryStat & { kind: "dir" })
export type Entry = LeafEntry | (EntryStat & { kind: "dir"; children: Map<string, EntryMetadata> })
