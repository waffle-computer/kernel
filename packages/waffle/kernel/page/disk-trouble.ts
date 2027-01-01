/** What went wrong with a volume: the disk Worker says it with a code, and the page throws an error with that code. */
import { SiteCleared } from "../../store/disk/disk-file.ts"
import { Trouble, VolumeError } from "../../store/disk/damage.ts"
import { MountOver } from "../../store/disk/disk-loop.ts"
import { Errno } from "../../vfs/errno.ts"
import type { StorageErrorDetail } from "../../vfs/runtime-error.ts"
import { VfsErrorCode as Code } from "../../vfs/shared/error-code.ts"
import { FileState } from "../tables/store.ts"
import type { DiskTrouble } from "./disk-messages.ts"
import { siteCleared } from "./site-cleared.ts"

/** This Worker knows what is wrong, and says so in the page's words. */
export class DiskRefusal extends Error {
  constructor(readonly trouble: DiskTrouble) {
    super(trouble.message)
  }
}
/** What browsers say of storage and of locks that the site may not have. */
export const DENIED: readonly string[] = ["SecurityError", "NotAllowedError"]
const FULL = "QuotaExceededError"
const CODES: Readonly<Record<Trouble, Code>> = {
  [Trouble.FOREIGN]: Code.UnsupportedFormat,
  [Trouble.UNKNOWN_VERSION]: Code.UnsupportedFormat,
  [Trouble.DAMAGED]: Code.CorruptDisk,
}
/** Before the volume was open, or after that. */
const isCleared = (error: unknown): boolean =>
  error instanceof SiteCleared || (error instanceof MountOver && error.state === FileState.CLEARED)
/** `volume`: which one it was, when that is not clear from the page's call. */
export function troubleOf(error: unknown, volume?: string): DiskTrouble {
  if (error instanceof DiskRefusal) return error.trouble
  if (isCleared(error)) return siteCleared()
  if (error instanceof VolumeError) return { code: CODES[error.trouble], message: error.message }
  const name = nameOf(error)
  if (DENIED.includes(name)) return notAllowed(error, volume)
  const what = volume === undefined ? "" : `volume ${volume}: `
  return { errno: name === FULL ? Errno.ENOSPC : Errno.EIO, message: what + storyOf(error) }
}
export const nameOf = (error: unknown): string =>
  String((error as Partial<Error> | undefined)?.name)
/** Firefox can end any question about files with `undefined`. A clear is one cause of that, but this alone doesn't prove one. */
const NO_REASON = "the browser refused the site's files and gave no reason"
/** Nobody expected it, so where it came from helps. Only Chromium says there what it is, too. Anything can be thrown. */
function storyOf(error: unknown): string {
  const what = String(error)
  if (error === undefined || error === null) return NO_REASON
  const { stack } = error as Partial<Error>
  if (typeof stack !== "string") return what
  return stack.startsWith(what) ? stack : `${what}\n${stack}`.trimEnd()
}
/** The site may not have what a volume needs. `file` is what it asked for. */
export const notAllowed = (error: unknown, file?: string): DiskTrouble => ({
  code: Code.StorageUnavailable,
  message: `This browser does not let the site keep files (${String(error)})`,
  detail: file === undefined ? undefined : detailOf(error, file),
})
/** The browser's own word for what it refused. */
export const detailOf = (error: unknown, file: string): StorageErrorDetail => {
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
/** Why a file did not open, for a person who can do something about it. A clear stays what it is: nobody has to open the file again. */
export function explained(error: unknown, file: string): DiskRefusal | SiteCleared {
  if (error instanceof SiteCleared) return error
  if (nameOf(error) === RESTART) return restartNeeded(error, file)
  return new DiskRefusal(troubleOf(error, file))
}
