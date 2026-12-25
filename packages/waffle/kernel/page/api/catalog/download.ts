/** Loads a program from a URL, up to a limit. */
const MOST_BYTES = 256 * 1024 * 1024
/** A program beside a script that Node or Bun runs. A page can't read these. */
const FILE = "file:"

/** The limit is checked now, so that a wrong one fails before anything is installed. */
export function downloadOf(
  url: URL,
  limit = MOST_BYTES,
): (signal: AbortSignal) => Promise<Uint8Array> {
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError("Program maxDownloadBytes must be a positive safe integer")
  // A URL can be changed later.
  const { href } = url
  return (signal) => download(href, limit, signal)
}

/** It settles only when the response is closed, so whoever waits for it knows that nothing goes on. */
async function download(href: string, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted()
  const response = await (href.startsWith(FILE) ? fromDisk(href) : fetch(href, { signal }))
  const body = response.body?.getReader()
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => (closing ??= quietly(body))
  const stop = (): void => void close()
  signal.addEventListener("abort", stop, { once: true })
  try {
    signal.throwIfAborted()
    if (!response.ok) throw new Error(`Program fetch failed: ${href} (${response.status})`)
    const isTooMuch = (bytes: number): boolean => bytes > limit
    const tooMuch = (): RangeError =>
      new RangeError(`Program download exceeds ${limit} bytes: ${href}`)
    const said = Number(response.headers.get("Content-Length"))
    if (isTooMuch(said)) throw tooMuch()
    const room = new Room(Number.isSafeInteger(said) && said > 0 ? said : 0)
    for (;;) {
      const { done, value } = (await body?.read()) ?? { done: true, value: undefined }
      signal.throwIfAborted()
      if (done || !value) return room.bytes
      if (isTooMuch(room.size + value.length)) throw tooMuch()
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
async function fromDisk(href: string): Promise<Response> {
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
