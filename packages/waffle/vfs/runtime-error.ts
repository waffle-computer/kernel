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
