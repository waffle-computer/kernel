/** Loads a program from a URL, up to a limit. */
const MOST_BYTES = 256 * 1024 * 1024
const FIRST_BYTES = 64 * 1024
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
    if (isTooMuch(Number(response.headers.get("Content-Length")))) throw tooMuch()
    const room = new Room(limit)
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

/** Bytes whose number nobody knows ahead. */
class Room {
  private all = new Uint8Array(0)
  size = 0
  constructor(private readonly limit: number) {}
  add(bytes: Uint8Array): void {
    const size = this.size + bytes.length
    if (size > this.all.length) this.grow(size)
    this.all.set(bytes, this.size)
    this.size = size
  }
  private grow(size: number): void {
    const room = Math.max(size, this.all.length * 2, FIRST_BYTES)
    const grown = new Uint8Array(Math.min(this.limit, room))
    grown.set(this.all.subarray(0, this.size))
    this.all = grown
  }
  get bytes(): Uint8Array {
    return this.all.subarray(0, this.size)
  }
}
