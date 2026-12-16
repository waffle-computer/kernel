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
