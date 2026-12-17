import { Errno, VfsErrnoError } from "../errno.js"
import { CorruptDiskError } from "./format.js"
import {
  OPFS_VFS,
  StorageUnavailableError,
  VfsError,
  type StorageErrorDetail,
} from "../runtime-error.js"
import { VfsErrorCode } from "../shared/error-code.js"

/** The failure codes an OPFS I/O Worker answers with. */
export const OpfsIoErrorCode = Object.freeze({
  STORAGE_UNAVAILABLE: VfsErrorCode.StorageUnavailable,
  /** A sync handle stayed held by another handle for the whole handoff budget. */
  STORAGE_HANDOFF_TIMEOUT: VfsErrorCode.StorageHandoffTimeout,
  /** The browser refused to resolve a directory or file the open needs; see `VfsErrorCode`. */
  STORAGE_RESTART_REQUIRED: VfsErrorCode.StorageRestartRequired,
  /** The disk stopped a handoff wait before its budget ran out. */
  ECANCELED: "ECANCELED",
  /** The volume directory holds extent files but no `meta`, as a partial clear leaves it. */
  CORRUPT_DISK: VfsErrorCode.CorruptDisk,
  /**
   * The volume's `meta` is gone or no longer holds the bytes the volume read and wrote: its
   * storage was cleared or replaced. The volume answers nothing but this from then on.
   */
  STORAGE_LOST: "STORAGE_LOST",
  ESTALE: "ESTALE",
  ENOENT: "ENOENT",
  ENOSPC: "ENOSPC",
  EIO: "EIO",
} as const)
export type OpfsIoErrorCode = (typeof OpfsIoErrorCode)[keyof typeof OpfsIoErrorCode]

export interface OpfsIoFailure {
  readonly code: OpfsIoErrorCode
  readonly message: string
  /** The browser's error, for failures that came from opening a sync handle or resolving a path. */
  readonly detail?: StorageErrorDetail
}

const ERRNO_BY_CODE = Object.freeze({
  [OpfsIoErrorCode.ECANCELED]: Errno.ECANCELED,
  [OpfsIoErrorCode.ESTALE]: Errno.ESTALE,
  [OpfsIoErrorCode.ENOENT]: Errno.ENOENT,
  [OpfsIoErrorCode.ENOSPC]: Errno.ENOSPC,
  [OpfsIoErrorCode.EIO]: Errno.EIO,
  // The volume owner, `OpfsExtentDisk`, reports this as `OWNER_LOST` before it gets here. Any
  // other caller sees the I/O failure it is.
  [OpfsIoErrorCode.STORAGE_LOST]: Errno.EIO,
} as const)

/** The error an OPFS I/O Worker's failure reply stands for. */
export function opfsIoError(failure: OpfsIoFailure): Error {
  if (failure.code === OpfsIoErrorCode.STORAGE_UNAVAILABLE) {
    return new StorageUnavailableError(failure.message)
  }
  if (
    failure.code === OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT ||
    failure.code === OpfsIoErrorCode.STORAGE_RESTART_REQUIRED
  ) {
    const options = failure.detail ? { detail: failure.detail } : {}
    return new VfsError(failure.code, OPFS_VFS, failure.message, options)
  }
  if (failure.code === OpfsIoErrorCode.CORRUPT_DISK) {
    return new CorruptDiskError(VfsErrorCode.CorruptDisk, failure.message)
  }
  return new VfsErrnoError(ERRNO_BY_CODE[failure.code], failure.message)
}
