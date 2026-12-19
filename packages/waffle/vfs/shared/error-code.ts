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
  /**
   * The initial OPFS listing failed with `InvalidStateError` and the root still matched a fresh
   * root. `detail` carries the path and browser error. Restart the browser if the failure persists.
   * Never clear data automatically. Another page may already have saved new files.
   */
  StorageRestartRequired: "STORAGE_RESTART_REQUIRED",
  ContentPending: "CONTENT_PENDING",
  IoError: "IO_ERROR",
} as const)
export type VfsErrorCode = (typeof VfsErrorCode)[keyof typeof VfsErrorCode]
