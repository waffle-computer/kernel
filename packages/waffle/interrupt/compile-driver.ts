import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { isStackExhaustion } from "../proc/intrinsics/core.js"
import { outOfMemory } from "../proc/start-failure.js"

const FIRST_SERVER_ERROR = 500
const WASM_TYPE = "application/wasm"
const MS_PER_SECOND = 1000

export interface DriverRequest {
  /** Ends the load. The result is a `RuntimeFileError` only when the reason is a `DownloadTimeout`. */
  readonly signal?: AbortSignal
  /** Set after a failed download, whose response the browser's HTTP cache may have kept. */
  readonly bypassCache?: boolean
}

/** The file did not arrive in time. Without this reason, whoever wanted the file has left. */
export class DownloadTimeout extends Error {
  override readonly name = "DownloadTimeout"
  constructor(limitMs: number) {
    super(`No complete response within ${limitMs / MS_PER_SECOND} s`)
  }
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
    if (signal?.aborted || !mayPass(error)) throw error
    return download(url, "reload", signal)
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

/** Whether nobody wants the file any more, so its load has not failed. */
function abandoned(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted && !(signal.reason instanceof DownloadTimeout)
}

/** Engines differ in what an ended request rejects with, so the signal's own reason goes first. */
function unreachable(
  url: URL,
  signal: AbortSignal | undefined,
  cause: unknown,
  status?: number,
): RuntimeFileError {
  return new RuntimeFileError(url, RuntimeFileFailure.UNREACHABLE, {
    status,
    cause: signal?.aborted ? signal.reason : cause,
  })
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
    if (abandoned(signal)) throw cause
    throw unreachable(url, signal, cause)
  }
  const { status } = response
  if (!response.ok) throw new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status })
  const type = response.headers.get("Content-Type")
  try {
    return { module: await WebAssembly.compileStreaming(response), url, status }
  } catch (cause) {
    if (abandoned(signal) || outOfMemory(cause)) throw cause
    // Browsers reject another content type and a body cut short alike, with a TypeError.
    const wrong = cause instanceof WebAssembly.CompileError || type?.toLowerCase() !== WASM_TYPE
    if (signal?.aborted || !wrong) throw unreachable(url, signal, cause, status)
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status, cause })
  }
}

async function compileFile(url: URL, signal: AbortSignal | undefined): Promise<DriverFile> {
  const adapter = "node:fs/promises"
  const files: {
    readFile(url: URL, options?: { signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>>
  } = await import(adapter)
  const bytes = await files.readFile(url, { signal }).catch((cause: unknown) => {
    if (abandoned(signal)) throw cause
    throw unreachable(url, signal, cause)
  })
  return { module: await WebAssembly.compile(bytes), url }
}
