/** What went wrong with a volume, in main's words: the disk Worker says it with a code, and the page throws an error with that code. */
import { SiteCleared } from "../../store/disk/disk-file.ts"
import { Trouble, VolumeError } from "../../store/disk/damage.ts"
import { VfsErrorCode as Code } from "../../vfs/shared/error-code.ts"
import type { DiskTrouble } from "./disk-messages.ts"

/** This Worker knows what is wrong, and says so in the page's words. */
export class DiskRefusal extends Error {
  constructor(readonly trouble: DiskTrouble) {
    super(trouble.message)
  }
}
const CODES: Readonly<Record<Trouble, Code>> = {
  [Trouble.FOREIGN]: Code.UnsupportedFormat,
  [Trouble.UNKNOWN_VERSION]: Code.UnsupportedFormat,
  [Trouble.DAMAGED]: Code.CorruptDisk,
}
export function troubleOf(error: unknown): DiskTrouble {
  if (error instanceof DiskRefusal) return error.trouble
  if (error instanceof SiteCleared) return { code: Code.OwnerLost, message: error.message }
  if (error instanceof VolumeError) return { code: CODES[error.trouble], message: error.message }
  // Nobody expected it, so where it came from helps.
  return { code: Code.IoError, message: String((error as Error).stack ?? error) }
}
/** The browser's own word for what it refused. */
export const detailOf = (error: unknown, file: string): NonNullable<DiskTrouble["detail"]> => {
  const { name, message } = error as Error
  return { name: String(name), message: String(message ?? error), file }
}

/** The browser knows the site's folder, but not what is in it. */
const RESTART = "InvalidStateError"
export const restartNeeded = (error: unknown, file: string): DiskRefusal =>
  new DiskRefusal({
    code: Code.StorageRestartRequired,
    message:
      "The browser has lost track of the site's files. Restart the browser if this happens again",
    detail: detailOf(error, file),
  })
/** Why a file did not open, for a person who can do something about it. */
export function explained(error: unknown, file: string): unknown {
  return (error as Partial<Error> | undefined)?.name === RESTART
    ? restartNeeded(error, file)
    : error
}
