/** A file of the runtime that a Worker could not load. An error doesn't keep its class on the way to the page, so only what it says goes. */
import {
  RuntimeFileError,
  type RuntimeFileFailure,
} from "../../../core/control/runtime-file-error.ts"

export interface UnloadedFile {
  readonly url: string
  readonly reason: RuntimeFileFailure
  readonly status: number | undefined
  readonly cause: string | undefined
}
export const unloadedOf = ({ url, reason, status, cause }: RuntimeFileError): UnloadedFile => ({
  url,
  reason,
  status,
  cause: cause instanceof Error ? String(cause) : undefined,
})
export const unloadedError = ({ url, reason, status, cause }: UnloadedFile): RuntimeFileError =>
  new RuntimeFileError(new URL(url), reason, { status, cause: cause && new Error(cause) })
