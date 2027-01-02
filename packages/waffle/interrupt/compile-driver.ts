import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import type { PreparedIdentity } from "../core/wasi/prepared-receipt.js"
import { isStackExhaustion } from "../proc/intrinsics/core.js"
import { outOfMemory } from "../proc/start-failure.js"
import { sha256Hex } from "./admitted-store.js"

const FIRST_SERVER_ERROR = 500
const WASM_TYPE = "application/wasm"
const MS_PER_SECOND = 1000

export interface DriverRequest {
  /** Ends the load. The result is a `RuntimeFileError` only when the reason is a `DownloadTimeout`. */
  readonly signal?: AbortSignal
  /** Set after a failed download, whose response the browser's HTTP cache may have kept. */
  readonly bypassCache?: boolean
  /** What the file has to contain. Any other file is `INVALID`, and no more than so many bytes are read. */
  readonly content?: PreparedIdentity
}

/** The file did not arrive in time. Without this reason, whoever wanted the file has left. */
export class DownloadTimeout extends Error {
  override readonly name = "DownloadTimeout"
  constructor(limitMs: number) {
    super(`No complete response within ${limitMs / MS_PER_SECOND} s`)
  }
}

class OtherContent extends Error {
  override readonly name = "OtherContent"
}

/** A compiled file. Without its `content`, only its first use shows whether it is the right one. */
export interface DriverFile {
  readonly module: WebAssembly.Module
  readonly url: URL
  readonly status?: number
}

/** Load and compile a file for `fork`. A request that may pass the second time is sent twice. */
export async function compileDriver(
  url: URL,
  { bypassCache = false, ...wanted }: DriverRequest = {},
): Promise<DriverFile> {
  if (url.protocol === "file:") return compileFile(url, wanted)
  try {
    return await download(url, bypassCache ? "reload" : "default", wanted)
  } catch (error) {
    if (wanted.signal?.aborted || !mayPass(error)) throw error
    return download(url, "reload", wanted)
  }
}
type Wanted = Pick<DriverRequest, "signal" | "content">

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

/** The same request may pass the second time. `compileDriver` has sent it twice by then, the second time past the browser's cache. */
export function mayPass(error: unknown): boolean {
  if (!(error instanceof RuntimeFileError)) return false
  if (error.reason === RuntimeFileFailure.UNREACHABLE) return true
  return error.status !== undefined && error.status >= FIRST_SERVER_ERROR
}

/**
 * One request. When it fails, the browser is told that nobody reads the rest of the answer, because a server may never end it.
 * That is a listener on `signal` and no `AbortSignal.any`, for which WebKit keeps a page for good.
 */
async function download(url: URL, cache: RequestCache, wanted: Wanted): Promise<DriverFile> {
  const { signal } = wanted
  const request = new AbortController()
  const end = (): void => request.abort(signal?.reason)
  signal?.addEventListener("abort", end, { once: true })
  if (signal?.aborted) end()
  try {
    return await answered(url, { cache, signal: request.signal }, wanted)
  } catch (error) {
    end()
    throw error
  } finally {
    signal?.removeEventListener("abort", end)
  }
}
async function answered(
  url: URL,
  request: RequestInit,
  { signal, content }: Wanted,
): Promise<DriverFile> {
  let response: Response
  try {
    response = await fetch(url, request)
  } catch (cause) {
    if (abandoned(signal)) throw cause
    throw unreachable(url, signal, cause)
  }
  const { status } = response
  if (!response.ok) throw new RuntimeFileError(url, RuntimeFileFailure.REFUSED, { status })
  const type = response.headers.get("Content-Type")
  try {
    return { module: await compileResponse(response, content), url, status }
  } catch (cause) {
    if (abandoned(signal) || outOfMemory(cause)) throw cause
    // Browsers reject another content type and a body cut short alike, with a TypeError.
    const wrong = isWrong(cause) || type?.toLowerCase() !== WASM_TYPE
    if (signal?.aborted || !wrong) throw unreachable(url, signal, cause, status)
    throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { status, cause })
  }
}

const isWrong = (cause: unknown): boolean =>
  cause instanceof WebAssembly.CompileError || cause instanceof OtherContent

/** Compiles it while it arrives. Nobody gets the module before the content is known, and until then it does nothing. */
async function compileResponse(
  response: Response,
  content: PreparedIdentity | undefined,
): Promise<WebAssembly.Module> {
  if (!content) return WebAssembly.compileStreaming(response)
  const other = response.clone()
  const [module] = await Promise.all([
    WebAssembly.compileStreaming(response),
    readUpTo(content.bytes, other).then((bytes) => mustBe(bytes, content)),
  ])
  return module
}
/** All of the answer, unless it is longer. */
async function readUpTo(most: number, { body }: Response): Promise<Uint8Array<ArrayBuffer>> {
  const all = new Uint8Array(most)
  const reader = body?.getReader()
  let size = 0
  for (;;) {
    const part = (await reader?.read())?.value
    if (!part) return all.subarray(0, size)
    if (size + part.length > most)
      throw new OtherContent(`The file has more than the ${most} bytes that are expected`)
    all.set(part, size)
    size += part.length
  }
}
async function mustBe(bytes: Uint8Array<ArrayBuffer>, { sha256 }: PreparedIdentity): Promise<void> {
  const is = await sha256Hex(bytes)
  if (is !== sha256)
    throw new OtherContent(`The file has the SHA-256 ${is}, but ${sha256} is expected`)
}

async function compileFile(url: URL, { signal, content }: Wanted): Promise<DriverFile> {
  const adapter = "node:fs/promises"
  const files: {
    readFile(url: URL, options?: { signal?: AbortSignal }): Promise<Uint8Array<ArrayBuffer>>
  } = await import(adapter)
  const bytes = await files.readFile(url, { signal }).catch((cause: unknown) => {
    if (abandoned(signal)) throw cause
    throw unreachable(url, signal, cause)
  })
  if (content)
    await mustBe(bytes, content).catch((cause: unknown) => {
      throw new RuntimeFileError(url, RuntimeFileFailure.INVALID, { cause })
    })
  return { module: await WebAssembly.compile(bytes), url }
}
