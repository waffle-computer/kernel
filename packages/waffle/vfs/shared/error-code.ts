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
   * The browser refused to resolve the workspace's OPFS directories with `InvalidStateError`, and
   * a listing of the site's OPFS fails too. Chromium does this after site data is cleared while a
   * page still used OPFS, until it is cleared again or the browser restarts; retrying does not
   * help. `detail` names the path and carries the browser's error.
   */
  StorageRestartRequired: "STORAGE_RESTART_REQUIRED",
  IoError: "IO_ERROR",
} as const)
export type VfsErrorCode = (typeof VfsErrorCode)[keyof typeof VfsErrorCode]
