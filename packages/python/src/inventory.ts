import { stdlib } from "#stdlib"
import { stdlibFiles } from "./archive.ts"
import { Preparation } from "./preparation.ts"
import { checkDescriptor, type PythonStdlib } from "./stdlib-tar.ts"

export { pythonStdlibUrl } from "./archive.ts"
export const PYTHON_STDLIB: PythonStdlib = Object.freeze({ ...stdlib })

export type PythonArchiveOptions = { readonly signal?: AbortSignal } & (
  | { readonly archiveUrl?: string | URL; readonly archive?: never }
  | { readonly archive: Uint8Array; readonly archiveUrl?: never }
)

/** Verify the packaged archive and return its regular files under relative paths.
 * The caller owns the bytes. No filesystem or installed program is involved. */
export async function readPythonStdlib(
  options: PythonArchiveOptions = {},
): Promise<ReadonlyMap<string, Uint8Array<ArrayBuffer>>> {
  const { signal } = options
  signal?.throwIfAborted()
  checkDescriptor(PYTHON_STDLIB)
  if (options.archive !== undefined && options.archiveUrl !== undefined)
    throw new TypeError("Choose archive or archiveUrl")
  const attempt = new Preparation()
  const abort = () => attempt.stop(signal?.reason)
  signal?.addEventListener("abort", abort, { once: true })
  try {
    const files = await attempt.run(() => stdlibFiles(options, PYTHON_STDLIB, attempt))
    signal?.throwIfAborted()
    return files
  } catch (error) {
    const errors = attempt.errors()
    if (errors.length > 1) throw new AggregateError(errors, "Python archive read failed")
    throw attempt.controller.signal.reason ?? error
  } finally {
    signal?.removeEventListener("abort", abort)
  }
}
