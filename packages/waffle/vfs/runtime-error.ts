export type VfsErrorCode =
  | "INVALID_VFS_SETTINGS"
  | "STORAGE_UNAVAILABLE"
  | "WORKSPACE_BUSY"
  | "UNSUPPORTED_FORMAT"
  | "OWNER_LOST"
  | "IO_ERROR"

export class VfsError extends Error {
  override readonly name: string = "VfsError"
  constructor(
    readonly code: VfsErrorCode,
    readonly vfs: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

export class StorageUnavailableError extends VfsError {
  override readonly name = "StorageUnavailableError"
  constructor(message: string, vfs = "waffle-vfs-opfs", options?: ErrorOptions) {
    super("STORAGE_UNAVAILABLE", vfs, message, options)
  }
}

export class UnsupportedFormatError extends Error {
  override readonly name = "UnsupportedFormatError"
  readonly code = "UNSUPPORTED_FORMAT" as const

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
