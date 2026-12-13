export type VfsErrorCode =
  | "INVALID_VFS_SETTINGS"
  | "STORAGE_UNAVAILABLE"
  | "WORKSPACE_BUSY"
  | "UNSUPPORTED_FORMAT"
  | "OWNER_LOST"
  | "IO_ERROR"

export class VfsError extends Error {
  override readonly name = "VfsError"
  constructor(
    readonly code: VfsErrorCode,
    readonly vfs: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}
