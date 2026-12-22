import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { outOfMemory } from "../proc/start-failure.js"

const FIRST_SERVER_ERROR = 500
const WASM_TYPE = "application/wasm"

/** Load and compile a Wafflify driver. A request that may pass the second time is sent twice. */
export async function compileDriver(url: URL, signal?: AbortSignal): Promise<WebAssembly.Module> {
  if (url.protocol === "file:") return compileFile(url, signal)
  try {
    return await download(url, signal)
  } catch (error) {
    if (!mayPass(error)) throw error
    return download(url, signal)
  }
}

function mayPass(error: unknown): boolean {
  if (!(error instanceof RuntimeFileError)) return false
  if (error.reason === RuntimeFileFailure.UNREACHABLE) return true
  return error.status !== undefined && error.status >= FIRST_SERVER_ERROR
}

async function download(url: URL, signal: AbortSignal | undefined): Promise<WebAssembly.Module> {
  let response: Response
  try {
    response = await fetch(url, { signal })
  } catch (cause) {
    if (signal?.aborted) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { cause })
  }
  const { status } = response
  if (!response.ok) throw new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status })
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

async function compileFile(url: URL, signal: AbortSignal | undefined): Promise<WebAssembly.Module> {
  const adapter = "node:fs/promises"
  const files: {
    readFile(url: URL, options?: { signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>>
  } = await import(adapter)
  const bytes = await files.readFile(url, { signal }).catch((cause: unknown) => {
    if (signal?.aborted) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { cause })
  })
  return WebAssembly.compile(bytes)
}
