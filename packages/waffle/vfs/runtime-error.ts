import { VfsErrorCode } from "./shared/error-code.js"

export { VfsErrorCode }

/** The `vfs` of errors raised by OPFS-backed storage. */
export const OPFS_VFS = "waffle-vfs-opfs"

/** @public The browser's own report of a storage failure, kept so the app can show it. */
export interface StorageErrorDetail {
  /** The `DOMException` name, such as `NoModificationAllowedError`. */
  readonly name: string
  readonly message: string
  /** The OPFS path the failed operation targeted, such as `waffle-disks-<suffix>/<workspace>/meta`. */
  readonly file: string
}

/** Why a runtime lost its workspaces, as `filesystem.onOwnershipLost` reports it. */
export const OwnerLossReason = Object.freeze({
  /** Another owner may have changed a workspace while it was parked, or holds it now. */
  Superseded: "superseded",
  /** A workspace's storage is gone, as when a parked or live workspace's site data is cleared. */
  StorageLost: "storage-lost",
  /** A storage Worker failed, or a volume could not let go of its storage cleanly. */
  Fault: "fault",
} as const)
/** @public A package entry exports it. */
export type OwnerLossReason = (typeof OwnerLossReason)[keyof typeof OwnerLossReason]

export interface OwnerLoss {
  readonly reason: OwnerLossReason
  readonly message: string
}

/** @public A package entry exports it. */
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

/** @public A package entry exports it. The browser denies the site its storage or its locks. */
export class StorageUnavailableError extends VfsError {
  override readonly name = "StorageUnavailableError"

  constructor(message: string, options?: ConstructorParameters<typeof VfsError>[3]) {
    super(VfsErrorCode.StorageUnavailable, OPFS_VFS, message, options)
  }
}

/** @public A package entry exports it. */
export class UnsupportedFormatError extends Error {
  override readonly name = "UnsupportedFormatError"
  readonly code = VfsErrorCode.UnsupportedFormat

  constructor(message = "Workspace uses an unsupported storage format") {
    super(message)
  }
}
