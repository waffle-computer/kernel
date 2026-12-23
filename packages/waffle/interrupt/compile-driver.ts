import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { isStackExhaustion } from "../proc/intrinsics/core.js"
import { outOfMemory } from "../proc/start-failure.js"

const FIRST_SERVER_ERROR = 500
const WASM_TYPE = "application/wasm"

/** A compiled file. Only its first use shows whether it is the driver. */
export interface DriverFile {
  readonly module: WebAssembly.Module
  readonly url: URL
  readonly status?: number
}

/** Load and compile a Wafflify driver. A request that may pass the second time is sent twice. */
export async function compileDriver(url: URL): Promise<DriverFile> {
  if (url.protocol === "file:") return compileFile(url)
  try {
    return await download(url, "default")
  } catch (error) {
    if (!mayPass(error)) throw error
    // The browser's HTTP cache may have kept the response that failed.
    return download(url, "reload")
  }
}

type Instantiate = (
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
) => WebAssembly.Instance
const newInstance: Instantiate = (module, imports) => new WebAssembly.Instance(module, imports)

/** An instance of the file on `memory`, once it has all the `required` functions. */
export function instantiateDriver(
  { module, url, status }: DriverFile,
  memory: WebAssembly.Memory,
  required: readonly string[],
  instantiate = newInstance,
): WebAssembly.Exports {
  let exports: WebAssembly.Exports
  try {
    exports = instantiate(module, { env: { memory } }).exports
  } catch (cause) {
    // The driver starts with a few shallow calls, so a full stack means another module.
    if (outOfMemory(cause) && !isStackExhaustion(cause)) throw cause
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status, cause })
  }
  if (required.every((name) => typeof exports[name] === "function")) return exports
  throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status })
}

function unreachable(url: URL, cause: unknown, status?: number): RuntimeFileError {
  return new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, { status, cause })
}

function mayPass(error: unknown): boolean {
  if (!(error instanceof RuntimeFileError)) return false
  if (error.reason === RuntimeFileFailure.UNREACHABLE) return true
  return error.status !== undefined && error.status >= FIRST_SERVER_ERROR
}

async function download(url: URL, cache: RequestCache): Promise<DriverFile> {
  let response: Response
  try {
    response = await fetch(url, { cache })
  } catch (cause) {
    throw unreachable(url, cause)
  }
  const { status } = response
  if (!response.ok) throw new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status })
  const type = response.headers.get("Content-Type")
  try {
    return { module: await WebAssembly.compileStreaming(response), url, status }
  } catch (cause) {
    if (outOfMemory(cause)) throw cause
    // Browsers reject another content type and a body cut short alike, with a TypeError.
    const wrong = cause instanceof WebAssembly.CompileError || type?.toLowerCase() !== WASM_TYPE
    if (!wrong) throw unreachable(url, cause, status)
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status, cause })
  }
}

async function compileFile(url: URL): Promise<DriverFile> {
  const adapter = "node:fs/promises"
  const files: { readFile(url: URL): Promise<Uint8Array<ArrayBuffer>> } = await import(adapter)
  const bytes = await files.readFile(url).catch((cause: unknown) => {
    throw unreachable(url, cause)
  })
  return { module: await WebAssembly.compile(bytes), url }
}
