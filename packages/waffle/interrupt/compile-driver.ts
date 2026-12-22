import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { outOfMemory } from "../proc/start-failure.js"

const FIRST_SERVER_ERROR = 500
const WASM_TYPE = "application/wasm"

export interface DriverRequest {
  readonly signal?: AbortSignal
  /** Set after a failed download, whose response the browser's HTTP cache may have kept. */
  readonly bypassCache?: boolean
}

/**
 * Load and compile a Wafflify driver that has all the `required` functions. A request that may
 * pass the second time is sent twice.
 */
export async function compileDriver(
  url: URL,
  required: readonly string[],
  { signal, bypassCache = false }: DriverRequest = {},
): Promise<WebAssembly.Module> {
  if (url.protocol === "file:") return compileFile(url, required, signal)
  try {
    return await download(url, required, bypassCache ? "reload" : "default", signal)
  } catch (error) {
    if (!mayPass(error)) throw error
    return download(url, required, "reload", signal)
  }
}

function mayPass(error: unknown): boolean {
  if (!(error instanceof RuntimeFileError)) return false
  if (error.reason === RuntimeFileFailure.UNREACHABLE) return true
  return error.status !== undefined && error.status >= FIRST_SERVER_ERROR
}

async function download(
  url: URL,
  required: readonly string[],
  cache: RequestCache,
  signal: AbortSignal | undefined,
): Promise<WebAssembly.Module> {
  let response: Response
  try {
    response = await fetch(url, { cache, signal })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { cause })
  }
  const { status } = response
  if (!response.ok) throw new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status })
  const module = await compileResponse(url, response, signal)
  if (!isDriver(module, required))
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status })
  return module
}

async function compileResponse(
  url: URL,
  response: Response,
  signal: AbortSignal | undefined,
): Promise<WebAssembly.Module> {
  const { status } = response
  const type = response.headers.get("Content-Type")
  try {
    return await WebAssembly.compileStreaming(response)
  } catch (cause) {
    if (signal?.aborted || outOfMemory(cause)) throw cause
    // Browsers reject another content type and a body cut short alike, with a TypeError.
    const arrived = cause instanceof WebAssembly.CompileError || type?.toLowerCase() !== WASM_TYPE
    const reason = arrived ? RuntimeFileFailure.INVALID : RuntimeFileFailure.UNREACHABLE
    throw new RuntimeFileError(url, reason, { status, cause })
  }
}

/** Whether `runDriver` can run the module: it supplies one memory and calls these functions. */
function isDriver(module: WebAssembly.Module, required: readonly string[]): boolean {
  const [memory, ...others] = WebAssembly.Module.imports(module)
  if (others.length > 0 || memory?.kind !== "memory") return false
  if (memory.module !== "env" || memory.name !== "memory") return false
  const exported = WebAssembly.Module.exports(module)
  return required.every((name) =>
    exported.some((entry) => entry.name === name && entry.kind === "function"),
  )
}

async function compileFile(
  url: URL,
  required: readonly string[],
  signal: AbortSignal | undefined,
): Promise<WebAssembly.Module> {
  const adapter = "node:fs/promises"
  const files: {
    readFile(url: URL, options?: { signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>>
  } = await import(adapter)
  const bytes = await files.readFile(url, { signal }).catch((cause: unknown) => {
    if (signal?.aborted) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { cause })
  })
  const module = await WebAssembly.compile(bytes)
  if (!isDriver(module, required)) throw new RuntimeFileError(url, RuntimeFileFailure.INVALID)
  return module
}
