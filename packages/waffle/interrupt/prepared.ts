import { readPreparedReceipt, type PreparedReceipt } from "../core/wasi/prepared-receipt.js"
import { ExecutableFormatError } from "../proc/start-errno.js"

export { WAFFLIFY_REVISION, type PreparedReceipt } from "../core/wasi/prepared-receipt.js"

/** At command load, invalid metadata is an executable format error. Runtime configuration
 * uses the same parser directly, before the process service loads. */
export function parsePreparedReceipt(value: unknown): PreparedReceipt {
  try {
    return readPreparedReceipt(value)
  } catch (error) {
    if (error instanceof TypeError) throw new ExecutableFormatError(error.message, { cause: error })
    throw error
  }
}
