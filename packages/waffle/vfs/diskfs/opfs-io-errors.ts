import { Errno, VfsErrnoError } from "../errno.js"
import {
  OPFS_VFS,
  StorageUnavailableError,
  VfsError,
  type StorageErrorDetail,
} from "../runtime-error.js"

/** The failure codes an OPFS I/O Worker answers with. */
export const OpfsIoErrorCode = Object.freeze({
  STORAGE_UNAVAILABLE: "STORAGE_UNAVAILABLE",
  /** A sync handle stayed held by another handle for the whole handoff budget. */
  STORAGE_HANDOFF_TIMEOUT: "STORAGE_HANDOFF_TIMEOUT",
  /** The disk stopped a handoff wait before its budget ran out. */
  ECANCELED: "ECANCELED",
  ESTALE: "ESTALE",
  ENOENT: "ENOENT",
  ENOSPC: "ENOSPC",
  EIO: "EIO",
} as const)
export type OpfsIoErrorCode = (typeof OpfsIoErrorCode)[keyof typeof OpfsIoErrorCode]

export interface OpfsIoFailure {
  readonly code: OpfsIoErrorCode
  readonly message: string
  /** The browser's error, for failures that came from opening a sync handle. */
  readonly detail?: StorageErrorDetail
}

const ERRNO_BY_CODE = Object.freeze({
  [OpfsIoErrorCode.ECANCELED]: Errno.ECANCELED,
  [OpfsIoErrorCode.ESTALE]: Errno.ESTALE,
  [OpfsIoErrorCode.ENOENT]: Errno.ENOENT,
  [OpfsIoErrorCode.ENOSPC]: Errno.ENOSPC,
  [OpfsIoErrorCode.EIO]: Errno.EIO,
} as const)

/** The error an OPFS I/O Worker's failure reply stands for. */
export function opfsIoError(failure: OpfsIoFailure): Error {
  if (failure.code === OpfsIoErrorCode.STORAGE_UNAVAILABLE) {
    return new StorageUnavailableError(failure.message)
  }
  if (failure.code === OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT) {
    const options = failure.detail ? { detail: failure.detail } : {}
    return new VfsError("STORAGE_HANDOFF_TIMEOUT", OPFS_VFS, failure.message, options)
  }
  return new VfsErrnoError(ERRNO_BY_CODE[failure.code], failure.message)
}
