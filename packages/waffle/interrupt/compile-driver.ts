import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { outOfMemory } from "../proc/start-failure.js"

const FIRST_SERVER_ERROR = 500
const WASM_TYPE = "application/wasm"

export interface DriverRequest {
  readonly signal?: AbortSignal
  /** Set after a failed download, whose response the browser's HTTP cache may have kept. */
  readonly bypassCache?: boolean
}

/** A compiled file. Only its first use shows whether it is the driver. */
export interface DriverFile {
  readonly module: WebAssembly.Module
  readonly url: URL
  readonly status?: number
}

/** Load and compile a Wafflify driver. A request that may pass the second time is sent twice. */
export async function compileDriver(
  url: URL,
  { signal, bypassCache = false }: DriverRequest = {},
): Promise<DriverFile> {
  if (url.protocol === "file:") return compileFile(url, signal)
  try {
    return await download(url, bypassCache ? "reload" : "default", signal)
  } catch (error) {
    if (!mayPass(error)) throw error
    return download(url, "reload", signal)
  }
}

/** An instance of the file on `memory`, once it has all the `required` functions. */
export function instantiateDriver(
  { module, url, status }: DriverFile,
  memory: WebAssembly.Memory,
  required: readonly string[],
): WebAssembly.Exports {
  let exports: WebAssembly.Exports
  try {
    exports = new WebAssembly.Instance(module, { env: { memory } }).exports
  } catch (cause) {
    if (outOfMemory(cause)) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status, cause })
  }
  if (required.every((name) => typeof exports[name] === "function")) return exports
  throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status })
}

function mayPass(error: unknown): boolean {
  if (!(error instanceof RuntimeFileError)) return false
  if (error.reason === RuntimeFileFailure.UNREACHABLE) return true
  return error.status !== undefined && error.status >= FIRST_SERVER_ERROR
}

async function download(
  url: URL,
  cache: RequestCache,
  signal: AbortSignal | undefined,
): Promise<DriverFile> {
  let response: Response
  try {
    response = await fetch(url, { cache, signal })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { cause })
  }
  const { status } = response
  if (!response.ok) throw new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status })
  const type = response.headers.get("Content-Type")
  try {
    return { module: await WebAssembly.compileStreaming(response), url, status }
  } catch (cause) {
    if (signal?.aborted || outOfMemory(cause)) throw cause
    // Browsers reject another content type and a body cut short alike, with a TypeError.
    const arrived = cause instanceof WebAssembly.CompileError || type?.toLowerCase() !== WASM_TYPE
    const reason = arrived ? RuntimeFileFailure.INVALID : RuntimeFileFailure.UNREACHABLE
    throw new RuntimeFileError(url, reason, { status, cause })
  }
}

async function compileFile(url: URL, signal: AbortSignal | undefined): Promise<DriverFile> {
  const adapter = "node:fs/promises"
  const files: {
    readFile(url: URL, options?: { signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>>
  } = await import(adapter)
  const bytes = await files.readFile(url, { signal }).catch((cause: unknown) => {
    if (signal?.aborted) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { cause })
  })
  return { module: await WebAssembly.compile(bytes), url }
}
