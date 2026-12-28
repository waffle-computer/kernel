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
import type { ChangesLostError } from "./types/files.ts"

export function errorOf(trouble: DiskTrouble): Error {
  const { message } = trouble
  if ("errno" in trouble) return new VfsErrnoError(trouble.errno, message)
  const { code, detail } = trouble
  if (code === Code.UnsupportedFormat) return new UnsupportedFormatError(message)
  if (code === Code.StorageUnavailable) return new StorageUnavailableError(message, { detail })
  return new VfsError(code, OPFS_VFS, message, { detail })
}
/** A page was closed, loaded again or ended while it was hidden, before its last changes were saved. */
export class ChangesLost extends Error implements ChangesLostError {
  override readonly name = "ChangesLostError"
  constructor(
    readonly workspace: string,
    readonly since: number,
    readonly until: number,
  ) {
    const from = since === 0 ? "its changes" : `changes after ${new Date(since).toISOString()}`
    super(
      `workspace "${workspace}": a page that was closed or hidden at ${new Date(until).toISOString()} had not saved ${from}`,
    )
  }
}
/** Changes that had been saved are not there any more, or that is in doubt. The volume goes on without them. */
export class SavesLost extends Error {
  /** `since`: in ms since 1970, or 0 when nothing at all is left. */
  constructor(
    readonly since: number,
    readonly isInDoubt = false,
  ) {
    const what =
      since === 0
        ? "everything that was saved"
        : `changes that were saved after ${new Date(since).toISOString()}`
    super(
      isInDoubt
        ? `the disk may have lost ${what}: it cannot read the place that would tell`
        : `the disk has lost ${what}`,
    )
  }
}
