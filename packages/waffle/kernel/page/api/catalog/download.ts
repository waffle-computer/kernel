/** Loads a program from a URL, up to a limit. */
import { checkResponse, type Download, tooMuch } from "../../../late/program-response.ts"
const MOST_BYTES = 256 * 1024 * 1024
/** A program beside a script that Node or Bun runs. A page can't read these. */
const FILE = "file:"

/** The limit is checked now, so that a wrong one fails before anything is installed. */
export function downloadOf(url: URL, limit = MOST_BYTES): Download {
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError("Program maxDownloadBytes must be a positive safe integer")
  // A URL can be changed later.
  const { href } = url
  return { href, limit }
}

/** It settles only when the response is closed, so whoever waits for it knows that nothing goes on. */
export async function download(
  input: Download | Response,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const url = input instanceof Response ? undefined : input
  const response = input instanceof Response ? input : await fetchProgram(input, signal)
  const body = response.body?.getReader()
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => (closing ??= quietly(body))
  const stop = (): void => void close()
  signal.addEventListener("abort", stop, { once: true })
  try {
    signal.throwIfAborted()
    const said = checkResponse(response, url)
    const room = new Room(url ? said : 0)
    for (;;) {
      const { done, value } = (await body?.read()) ?? { done: true, value: undefined }
      signal.throwIfAborted()
      if (done || !value) return room.bytes
      if (url && room.size + value.length > url.limit) throw tooMuch(url)
      room.add(value)
    }
  } catch (error) {
    stop()
    throw error
  } finally {
    signal.removeEventListener("abort", stop)
    await closing
  }
}
async function fetchProgram({ href }: Download, signal: AbortSignal): Promise<Response> {
  signal.throwIfAborted()
  if (!href.startsWith(FILE)) return fetch(href, { signal })
  const { fetchFile } = await import("#host")
  return fetchFile(href)
}
/** What goes wrong here says less than the error that led to it. */
async function quietly(body: ReadableStreamDefaultReader<Uint8Array> | undefined): Promise<void> {
  await body?.cancel().catch(() => {})
}

/**
 * What has come. With the right size said ahead, it is copied once and needs no second buffer. That size can be wrong, for example
 * because it is that of a compressed file. Then the rest is kept in the pieces that came, and all is put together at the end.
 */
class Room {
  private readonly first: Uint8Array
  private firstSize = 0
  private readonly rest: Uint8Array[] = []
  size = 0
  constructor(said: number) {
    this.first = new Uint8Array(said)
  }
  add(bytes: Uint8Array): void {
    this.size += bytes.length
    if (this.rest.length > 0 || this.firstSize + bytes.length > this.first.length)
      return void this.rest.push(bytes)
    this.first.set(bytes, this.firstSize)
    this.firstSize += bytes.length
  }
  /** In a buffer of just this size, because a message takes all of a buffer along. */
  get bytes(): Uint8Array {
    if (this.size === this.first.length) return this.first
    const all = new Uint8Array(this.size)
    let at = 0
    for (const part of [this.first.subarray(0, this.firstSize)].concat(this.rest)) {
      all.set(part, at)
      at += part.length
    }
    return all
  }
}
