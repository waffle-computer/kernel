/** What the page throws and tells for what its disk Worker says. */
import { VfsErrnoError } from "../../vfs/errno.ts"
import {
  OPFS_VFS,
  StorageUnavailableError,
  UnsupportedFormatError,
  VfsError,
} from "../../vfs/runtime-error.ts"
import { VfsErrorCode as Code } from "../../vfs/shared/error-code.ts"
import type { DiskTrouble } from "./disk-messages.ts"

export function errorOf(trouble: DiskTrouble): Error {
  const { message } = trouble
  if ("errno" in trouble) return new VfsErrnoError(trouble.errno, message)
  const { code, detail } = trouble
  if (code === Code.UnsupportedFormat) return new UnsupportedFormatError(message)
  if (code === Code.StorageUnavailable) return new StorageUnavailableError(message, { detail })
  return new VfsError(code, OPFS_VFS, message, { detail })
}
/** Changes that had been saved are not there any more. The volume goes on without them. */
export class SavesLost extends Error {
  /** `since`: in ms since 1970, or 0 when nothing at all is left. */
  constructor(readonly since: number) {
    super(
      since === 0
        ? "the disk has lost everything that was saved"
        : `the disk has lost changes that were saved after ${new Date(since).toISOString()}`,
    )
  }
}
