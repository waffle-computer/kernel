import {
  compileDriver,
  DownloadTimeout,
  type DriverFile,
} from "../../../interrupt/compile-driver.ts"
import { RuntimeFileError, RuntimeFileFailure } from "../../../core/control/runtime-file-error.ts"
import { mustBeOurs } from "../../core.ts"
import { EXCHANGE_VALUES } from "./contract.ts"
import type { loadExchange } from "./exchange.ts"

/** Includes the retry after a connection failure, as for a file of fork companions. */
const LIMIT_MS = 45_000

/** Refuses one of another build, as the page does with the other modules of the kernel. */
function ours({ module, url, status }: DriverFile): WebAssembly.Module {
  try {
    mustBeOurs(module)
  } catch (cause) {
    throw new RuntimeFileError(url, RuntimeFileFailure.OTHER_VERSION, { status, cause })
  }
  return module
}

/** One per program Worker. A host that lays out its own files supplies their directory.
 * Call before taking Busy. Only the binder is shared, never a guest or its instance. */
export function exchangeLoader(folder?: string | URL) {
  let pending: ReturnType<typeof loadExchange> | undefined
  let bypassCache = false

  async function moduleOf(file: string) {
    // Keep the literal for bundlers. Even this small asset belongs outside the Worker script.
    const url = folder
      ? new URL(file, folder)
      : new URL("../../core/exchange.wasm?no-inline", import.meta.url)
    const request = new AbortController()
    const timer = setTimeout(() => request.abort(new DownloadTimeout(LIMIT_MS)), LIMIT_MS)
    try {
      return ours(await compileDriver(url, { signal: request.signal, bypassCache }))
    } finally {
      clearTimeout(timer)
    }
  }

  return () => {
    pending ??= import("./exchange.ts")
      .then(({ loadExchange }) => loadExchange(moduleOf, EXCHANGE_VALUES))
      .catch((error: unknown) => {
        pending = undefined
        bypassCache = true
        throw error
      })
    return pending
  }
}
