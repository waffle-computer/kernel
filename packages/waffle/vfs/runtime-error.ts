/** Why a filesystem or workspace operation failed, as `VfsError.code` reports it. */
export const VfsErrorCode = Object.freeze({
  InvalidVfsSettings: "INVALID_VFS_SETTINGS",
  StorageUnavailable: "STORAGE_UNAVAILABLE",
  WorkspaceBusy: "WORKSPACE_BUSY",
  StorageHandoffTimeout: "STORAGE_HANDOFF_TIMEOUT",
  /** The volume's own bytes are damaged; a named root can be erased with `workspaces.eraseCorrupt`. */
  CorruptDisk: "CORRUPT_DISK",
  UnsupportedFormat: "UNSUPPORTED_FORMAT",
  OwnerLost: "OWNER_LOST",
  IoError: "IO_ERROR",
} as const)
export type VfsErrorCode = (typeof VfsErrorCode)[keyof typeof VfsErrorCode]

/** The `vfs` of errors raised by OPFS-backed storage. */
export const OPFS_VFS = "waffle-vfs-opfs"

/** The browser's own report of a storage failure, kept so the app can show it. */
export interface StorageErrorDetail {
  /** The `DOMException` name, such as `NoModificationAllowedError`. */
  readonly name: string
  readonly message: string
  /** The OPFS path the failed operation targeted, such as `waffle-disks/<workspace>/meta`. */
  readonly file: string
}

/** Why a runtime lost its workspaces, as `filesystem.onOwnershipLost` reports it. */
export const OwnerLossReason = Object.freeze({
  /** Another owner may have changed a workspace while it was parked, or holds it now. */
  Superseded: "superseded",
  /** A parked workspace's storage is gone. */
  StorageLost: "storage-lost",
  /** A storage Worker failed, or a volume could not let go of its storage cleanly. */
  Fault: "fault",
} as const)
export type OwnerLossReason = (typeof OwnerLossReason)[keyof typeof OwnerLossReason]

export interface OwnerLoss {
  readonly reason: OwnerLossReason
  readonly message: string
}

export class VfsError extends Error {
  override readonly name: string = "VfsError"
  readonly detail: StorageErrorDetail | undefined
  constructor(
    readonly code: VfsErrorCode,
    readonly vfs: string,
    message: string,
    options?: ErrorOptions & { readonly detail?: StorageErrorDetail },
  ) {
    super(message, options)
    this.detail = options?.detail
  }
}

export class StorageUnavailableError extends VfsError {
  override readonly name = "StorageUnavailableError"
  constructor(message: string, vfs = OPFS_VFS, options?: ErrorOptions) {
    super(VfsErrorCode.StorageUnavailable, vfs, message, options)
  }
}

/** A `VfsError` as it crosses a Worker boundary. */
export interface WireVfsError {
  readonly code: VfsErrorCode
  readonly vfs: string
  readonly detail?: StorageErrorDetail
}

export function wireVfsError(error: VfsError): WireVfsError {
  return error.detail
    ? { code: error.code, vfs: error.vfs, detail: error.detail }
    : { code: error.code, vfs: error.vfs }
}

export function vfsErrorFromWire(wire: WireVfsError, message: string): VfsError {
  if (wire.code === VfsErrorCode.StorageUnavailable)
    return new StorageUnavailableError(message, wire.vfs)
  return new VfsError(wire.code, wire.vfs, message, wire.detail ? { detail: wire.detail } : {})
}

export class UnsupportedFormatError extends Error {
  override readonly name = "UnsupportedFormatError"
  readonly code = VfsErrorCode.UnsupportedFormat

  constructor(message = "Workspace uses an unsupported storage format") {
    super(message)
  }
}

/**
 * Raised when a catalog OPFS I/O Worker could not be proven stopped after a failed or timed-out
 * transaction. Callers holding the origin catalog Web Lock keep holding it until `untilRetired`
 * settles while immediately rejecting the caller with `cause`.
 */
export class UnretiredCatalogWorkerError extends Error {
  override readonly name = "UnretiredCatalogWorkerError"
  override readonly cause: unknown
  readonly untilRetired: Promise<void>

  constructor(cause: unknown, untilRetired: Promise<void>) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.cause = cause
    this.untilRetired = untilRetired
  }
}
