/** Compile the bytes the page will vouch for. Nothing is adopted until the page has the result. */
import type { PreparedIdentity } from "../../../core/wasi/prepared-receipt.ts"
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"
import { Sha256Hasher } from "../../../vfs/diskfs/crc32.ts"
import { UnsupportedImport, wantedBy } from "../../abi/wanted.ts"
import {
  checkResponse,
  type Download,
  End,
  Failure,
  type StreamFailure,
  type Piece,
  piecesOf,
  tooMuch,
} from "../../late/program-response.ts"
import { hexOf } from "../../late/source.ts"
import { NONE } from "../../tables/layout.ts"
import { compilePrepared, unpack } from "../compile.ts"
import { PackedError } from "../packed.ts"
import { RESET } from "../first-memory.ts"
import { exportedFunction, Module } from "./wasm-module.ts"
import type { Compiled } from "../program.ts"
import { joined, Section, sectionsOfStranger } from "../wasm-code.ts"

class Invalid extends Error {}
const WRONG = "is not what its receipt says"
const PULL = "pull"

export async function compileStream(
  output: PreparedIdentity,
  port: MessagePort,
  url?: Download,
  checked = false,
): Promise<Compiled | StreamFailure> {
  const stop = new AbortController()
  const progress: Progress = { verified: false, failure: undefined }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const body = url ? await fetchBody(url, port, stop) : fromPage(port)
    reader = body.getReader()
    const program = await compileBody(reader, output, url, progress, checked)
    if (program.fork) throw new Invalid("needs a receipt for fork")
    wantedBy(program.module)
    return program
  } catch (error) {
    stop.abort()
    void reader?.cancel().catch(() => {})
    return progress.failure ?? failureOf(error, progress.verified)
  } finally {
    port.close()
  }
}

interface Progress {
  verified: boolean
  failure: StreamFailure | undefined
}
function failureOf(error: unknown, verified: boolean): StreamFailure {
  const message = error instanceof Error ? error.message : String(error)
  if (isFailedAllocation(error)) return { failure: Failure.RANGE, message }
  if (error instanceof TypeError) return { failure: Failure.TYPE, message }
  if (verified && (error instanceof UnsupportedImport || error instanceof PackedError))
    return { failure: Failure.REFUSED, message }
  // An engine can refuse valid code. WebKit even reports exhausted executable memory as a CompileError.
  if (error instanceof WebAssembly.CompileError || error instanceof WebAssembly.LinkError) {
    if (/out of (executable )?memory/i.test(message)) return { failure: Failure.RANGE, message }
    return { failure: verified ? Failure.ENGINE : Failure.INVALID, message }
  }
  if (error instanceof Invalid || error instanceof SyntaxError)
    return { failure: Failure.INVALID, message }
  return { failure: Failure.DOWNLOAD, message }
}

async function fetchBody(
  url: Download,
  port: MessagePort,
  stop: AbortController,
): Promise<ReadableStream<Uint8Array>> {
  port.onmessage = () => stop.abort()
  const response = await fetch(url.href, { signal: stop.signal })
  checkResponse(response, url)
  if (!response.body) throw new Error("Missing program body")
  return response.body
}
function fromPage(port: MessagePort): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        port.onmessage = ({ data }: MessageEvent<Piece>) => {
          if (data instanceof Uint8Array) return controller.enqueue(data)
          port.onmessage = null
          if (data === End.DONE) return controller.close()
          controller.error(new Error("Program download stopped"))
        }
      },
      pull() {
        port.postMessage(PULL)
      },
    },
    { highWaterMark: 0 },
  )
}

/** Hash exactly what the compiler receives, and never give it EOF until the receipt matches. */
function verified(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  output: PreparedIdentity,
  url: Download | undefined,
  progress: Progress,
) {
  const hash = new Sha256Hasher()
  let size = 0
  const read = piecesOf(reader)
  return async (): Promise<Uint8Array | undefined> => {
    const value = await read()
    if (!value) {
      if (size !== output.bytes || hexOf(new Int32Array(hash.digest().buffer)) !== output.sha256)
        throw new Invalid(WRONG)
      progress.verified = true
      return undefined
    }
    size += value.length
    if (url && size > url.limit) throw tooMuch(url)
    if (size > output.bytes) throw new Invalid(WRONG)
    hash.update(value)
    return value
  }
}

/** Wafflify output can also have a receipt. Only the packer adds RESET. Read through the exports
 * to decide whether the whole-file rewrite is needed, retaining the imports for private memory limits. */
async function compileBody(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  output: PreparedIdentity,
  url: Download | undefined,
  progress: Progress,
  checked: boolean,
): Promise<Compiled> {
  const take = verified(reader, output, url, progress)
  // An engine may replace the error thrown by a stream with its own CompileError.
  const read = () =>
    take().catch((error: unknown) => {
      progress.failure = failureOf(error, false)
      throw error
    })
  const pieces: Uint8Array[] = []
  let size = 0
  let next = 0
  for (let bytes = await read(); bytes; bytes = await read()) {
    if (!bytes.length) continue
    pieces.push(bytes)
    size += bytes.length
    if (size < next) continue
    const prefix = pieces.length === 1 ? bytes : joined(pieces)
    const exports = sectionsOfStranger(prefix)?.find(({ id }) => id === Section.EXPORT)
    if (!exports || exports.end > size) {
      next = Math.min(output.bytes, Math.max(size * 2, exports?.end ?? 0))
      continue
    }
    const module = new Module(prefix.subarray(0, exports.end))
    if (exportedFunction(module, RESET) === undefined) break
    const imports = module.part(Section.IMPORT)
    if (!imports) throw new Invalid("Missing program imports")
    return compilePacked(pieces, prefix.slice(0, imports.end), read)
  }
  for (let bytes = await read(); bytes; bytes = await read()) pieces.push(bytes)
  return compilePrepared(joined(pieces), NONE, checked)
}

async function compilePacked(
  pieces: Uint8Array[],
  imports: Uint8Array,
  read: ReturnType<typeof verified>,
): Promise<Compiled> {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const bytes of pieces) controller.enqueue(bytes)
      pieces.length = 0
    },
    async pull(controller) {
      const bytes = await read()
      if (!bytes) return controller.close()
      controller.enqueue(bytes)
    },
  })
  const headers = { "Content-Type": "application/wasm" }
  const module = await WebAssembly.compileStreaming(new Response(body, { headers }))
  return unpack(NONE, module, imports)
}
