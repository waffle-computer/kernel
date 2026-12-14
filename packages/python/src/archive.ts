import { StdlibTar, type PythonStdlib } from "./stdlib-tar.ts"
import type { Preparation } from "./preparation.ts"

export type PythonArchiveSource = Uint8Array | (() => Uint8Array | Promise<Uint8Array>)
export type PythonPayloadOptions =
  | { readonly archiveUrl?: string | URL; readonly archive?: never }
  | { readonly archive: PythonArchiveSource; readonly archiveUrl?: never }

export function pythonStdlibUrl(): URL {
  return new URL("../assets/python-stdlib.tgz", import.meta.url)
}

const INPUT_CHUNK = 64 * 1024
const mismatch = () => new Error("Python archive byte count mismatch")

async function download(url: URL, length: number, attempt: Preparation) {
  const signal = attempt.controller.signal
  const response = await fetch(url, { signal })
  if (!response.ok) {
    const error = new Error(`Python archive fetch failed: ${url} (${response.status})`)
    attempt.stop(error)
    await response.body?.cancel(error).catch((failure: unknown) => attempt.cleanup(failure))
    throw error
  }
  const reader = response.body?.getReader()
  if (!reader) throw mismatch()
  let cancellation: Promise<void> | undefined
  const cancel = () => {
    cancellation ??= reader.cancel(signal.reason).catch((error: unknown) => attempt.cleanup(error))
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    signal.throwIfAborted()
    const bytes = new Uint8Array(length)
    let offset = 0
    for (;;) {
      const part = await reader.read()
      signal.throwIfAborted()
      if (part.done) break
      if (part.value.length > length - offset) throw mismatch()
      bytes.set(part.value, offset)
      offset += part.value.length
    }
    if (offset !== length) throw mismatch()
    return bytes
  } catch (error) {
    attempt.stop(error)
    cancel()
    throw error
  } finally {
    signal.removeEventListener("abort", cancel)
    await cancellation
    reader.releaseLock()
  }
}

async function compressed(options: PythonPayloadOptions, length: number, attempt: Preparation) {
  if (options.archive !== undefined) {
    const bytes = typeof options.archive === "function" ? await options.archive() : options.archive
    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) throw mismatch()
    return new Uint8Array(bytes)
  }
  const url = new URL(
    options.archiveUrl ?? pythonStdlibUrl(),
    globalThis.document?.baseURI ?? import.meta.url,
  )
  return download(url, length, attempt)
}

async function writeCompressed(
  writer: WritableStreamDefaultWriter<BufferSource>,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK) {
    signal.throwIfAborted()
    await writer.write(bytes.subarray(offset, offset + INPUT_CHUNK))
  }
  await writer.close()
}

async function readTar(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  descriptor: PythonStdlib,
  signal: AbortSignal,
) {
  const tar = new StdlibTar(descriptor)
  for (;;) {
    const part = await reader.read()
    signal.throwIfAborted()
    if (part.done) return tar.finish()
    tar.push(part.value)
  }
}

export async function inflate(
  bytes: Uint8Array<ArrayBuffer>,
  descriptor: PythonStdlib,
  attempt: Preparation,
  stream = new DecompressionStream("gzip"),
) {
  attempt.controller.signal.throwIfAborted()
  const writer = stream.writable.getWriter()
  const reader = stream.readable.getReader()
  const signal = attempt.controller.signal
  let cancellation: Promise<unknown> | undefined
  const cancel = () => {
    cancellation ??= Promise.allSettled([reader.cancel(signal.reason), writer.abort(signal.reason)])
  }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    const input = attempt.run(() => writeCompressed(writer, bytes, signal))
    const output = attempt.run(() => readTar(reader, descriptor, signal))
    const [, result] = await Promise.allSettled([input, output])
    signal.throwIfAborted()
    if (result.status === "rejected") throw result.reason
    return result.value
  } finally {
    signal.removeEventListener("abort", cancel)
    await cancellation
    writer.releaseLock()
    reader.releaseLock()
  }
}

export async function stdlibFiles(
  options: PythonPayloadOptions,
  descriptor: PythonStdlib,
  attempt: Preparation,
) {
  const bytes = await compressed(options, descriptor.compressedBytes, attempt)
  attempt.controller.signal.throwIfAborted()
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  attempt.controller.signal.throwIfAborted()
  const sha256 = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")
  if (sha256 !== descriptor.sha256) throw new Error("Python archive SHA-256 mismatch")
  return inflate(bytes, descriptor, attempt)
}
