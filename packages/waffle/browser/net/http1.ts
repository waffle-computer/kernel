// Just enough HTTP/1.1 for preview connections: serialize a browser request into the bytes a guest
// server reads, and parse the bytes it writes back into a response head plus a body stream.

import { HttpMethod } from "./net-constants.js"

const decoder = new TextDecoder()
/** `String.fromCharCode` takes so many at once in every engine. */
const LETTERS_AT_ONCE = 4096
const LAST_BYTE = 0xff
const LF = 10
const CR = 13
/** A line of a head may end without its CR, as RFC 9112 (2.2) allows and browsers take it. A CR alone ends none. */
const HEAD_LINE_END = /\r?\n/

const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const HTTP_FIELD_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/
const ORIGIN_FORM_TARGET = /^\/[\x21-\x7e]*$/
const HTTP_VISIBLE_ASCII = /^[\x21-\x7e]+$/
const HTTP_HOST_FORBIDDEN = /[/?#@\\]/
const OPTIONS_METHOD = "OPTIONS"
const ASTERISK_TARGET = "*"

/** Headers the bridge sets itself (framing and connection management). */
const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "upgrade",
])

/**
 * Head bytes as one letter each, as browsers and Node have them. Not `TextDecoder("latin1")`: that is Windows-1252, which
 * has letters above U+00FF for some bytes.
 */
function lettersOf(bytes: Uint8Array): string {
  let letters = ""
  for (let at = 0; at < bytes.length; at += LETTERS_AT_ONCE)
    letters += String.fromCharCode(...bytes.subarray(at, at + LETTERS_AT_ONCE))
  return letters
}

/** The way back. A letter that is no byte is refused and not cut, because U+010A would become a line end. */
function bytesOf(letters: string): Uint8Array {
  const bytes = new Uint8Array(letters.length)
  for (let at = 0; at < letters.length; at++) {
    const letter = letters.charCodeAt(at)
    if (letter > LAST_BYTE) throw new TypeError("Invalid HTTP header")
    bytes[at] = letter
  }
  return bytes
}

export interface PreviewRequest {
  method: string
  /** Path and query, like "/api?x=1". */
  target: string
  /** One letter for each byte of a value, as in `fetch`. */
  headers: [string, string][]
  body: Uint8Array | null
}

function validateMethod(method: string): void {
  if (typeof method !== "string" || !HTTP_TOKEN.test(method))
    throw new TypeError("Invalid HTTP method")
}

function validateOriginFormTarget(target: string): void {
  if (typeof target !== "string" || !ORIGIN_FORM_TARGET.test(target) || target.includes("#"))
    throw new TypeError("Invalid HTTP request target")
}

function validateRequestTarget(method: string, target: string): void {
  if (method === OPTIONS_METHOD && target === ASTERISK_TARGET) return
  validateOriginFormTarget(target)
}

function validateHost(host: string): void {
  if (typeof host !== "string" || host.length === 0) throw new TypeError("Invalid HTTP host")
  if (!HTTP_VISIBLE_ASCII.test(host) || HTTP_HOST_FORBIDDEN.test(host))
    throw new TypeError("Invalid HTTP host")
  let url: URL
  try {
    url = new URL(`http://${host}/`)
  } catch {
    throw new TypeError("Invalid HTTP host")
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    url.port === "0"
  )
    throw new TypeError("Invalid HTTP host")
  const lower = host.toLowerCase()
  const normalized = url.port === "" && lower.endsWith(":80") ? `${url.host}:80` : url.host
  if (lower !== normalized) throw new TypeError("Invalid HTTP host")
}

export function validateHeaderPairs(headers: readonly [string, string][]): [string, string][] {
  if (!Array.isArray(headers)) throw new TypeError("Invalid HTTP headers")
  return headers.map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("Invalid HTTP header pair")
    const [name, value] = pair
    if (
      typeof name !== "string" ||
      typeof value !== "string" ||
      !HTTP_TOKEN.test(name) ||
      !HTTP_FIELD_VALUE.test(value)
    )
      throw new TypeError("Invalid HTTP header")
    return [name, value]
  })
}

/** `GET /path HTTP/1.1` + headers + body. One request per connection (`Connection: close`). */
export function serializeRequest(req: PreviewRequest, host: string): Uint8Array {
  const { method, target } = req
  validateMethod(method)
  validateRequestTarget(method, target)
  validateHost(host)
  const headers = validateHeaderPairs(req.headers)
  const lines = [`${method} ${target} HTTP/1.1`, `host: ${host}`]
  for (const [name, value] of headers) {
    if (!HOP_BY_HOP.has(name.toLowerCase())) lines.push(`${name}: ${value}`)
  }
  const body = req.body ?? EMPTY
  if (body.length > 0 || (method !== HttpMethod.Get && method !== HttpMethod.Head))
    lines.push(`content-length: ${body.length}`)
  lines.push("connection: close", "", "")
  const head = bytesOf(lines.join("\r\n"))
  const out = new Uint8Array(head.length + body.length)
  out.set(head)
  out.set(body, head.length)
  return out
}

/** Upgrade requests retain Connection and Upgrade fields and have no synthesized body framing. */
export function serializeUpgrade(
  request: Pick<PreviewRequest, "method" | "target" | "headers">,
  host: string,
): Uint8Array {
  const { method, target } = request
  validateMethod(method)
  validateOriginFormTarget(target)
  validateHost(host)
  const headers = validateHeaderPairs(request.headers)
  const lines = [`${method} ${target} HTTP/1.1`, `Host: ${host}`]
  for (const [name, value] of headers) {
    if (name.toLowerCase() !== "host") lines.push(`${name}: ${value}`)
  }
  lines.push("", "")
  return bytesOf(lines.join("\r\n"))
}

/** One letter for each byte that the server sent, in the reason and in the values. */
export interface ResponseHead {
  status: number
  statusText: string
  headers: [string, string][]
}

export interface ResponseSink {
  head(head: ResponseHead): void
  data(chunk: Uint8Array<ArrayBuffer>): void | Promise<void>
  end(): void
  error(message: string): void
}

/** The parser's sink takes body bytes synchronously and keeps any delivery receipt itself. */
export interface ParsedResponseSink extends Omit<ResponseSink, "data"> {
  data(chunk: Uint8Array<ArrayBuffer>): void
}

/** Where the response parser is in the current message; the value also names the state in limit errors. */
const ParserState = {
  Head: "head",
  Length: "length",
  ChunkSize: "chunk-size",
  ChunkData: "chunk-data",
  ChunkCrlf: "chunk-crlf",
  Trailers: "trailers",
  Close: "close",
  Done: "done",
} as const
type State = (typeof ParserState)[keyof typeof ParserState]

const NO_BODY = new Set([204, 205, 304])

/** Whether a final HTTP response has no body per RFC 9110 (HEAD, 204, 205, 304). */
export function isBodylessHttpResponse(method: string, status: number): boolean {
  return method.toUpperCase() === HttpMethod.Head || NO_BODY.has(status)
}
const MAX_HEAD_BYTES = 64 * 1024
const MAX_CHUNK_LINE_BYTES = 8 * 1024
const MAX_TRAILER_BYTES = 64 * 1024
const MIN_STORE_BYTES = 128
const CRLF_BYTES = 2
/** The LF of the last line, and a blank line. */
const HEAD_END_BYTES = 3
const EMPTY = new Uint8Array(0)

/** Incremental HTTP/1.1 response parser. Feed it with `push`, then `end` when the connection closes. */
export class ResponseParser {
  private pending: Uint8Array = EMPTY
  /** Owned storage for unfinished metadata; within one push `pending` may view caller bytes. */
  private store: Uint8Array = EMPTY
  /** Leading `pending` bytes already searched for the current delimiter. */
  private scanned = 0
  private state: State = ParserState.Head
  private remaining = 0
  private trailerBytes = 0

  constructor(
    private sink: ParsedResponseSink,
    /** Responses to HEAD have no body whatever their headers say. */
    private isHead = false,
  ) {}

  get done(): boolean {
    return this.state === ParserState.Done
  }

  push(bytes: Uint8Array): void {
    if (this.state === ParserState.Done) return
    try {
      while (bytes.length > 0 && !this.done) {
        // Recheck framing after each bounded metadata slice; body delivery has no byte cap.
        const count = this.inputCount(bytes.length)
        this.append(bytes.subarray(0, count))
        bytes = bytes.subarray(count)
        this.process()
      }
      this.retain()
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err))
    }
  }

  private inputCount(available: number): number {
    let limit = available
    switch (this.state) {
      case ParserState.Length:
      case ParserState.ChunkData:
        limit = this.remaining
        break
      case ParserState.Head:
        limit = MAX_HEAD_BYTES - this.pending.length
        break
      case ParserState.ChunkSize:
        limit = MAX_CHUNK_LINE_BYTES - this.pending.length
        break
      case ParserState.Trailers:
        limit = MAX_TRAILER_BYTES - this.trailerBytes - this.pending.length
        break
      case ParserState.ChunkCrlf:
        limit = 2 - this.pending.length
        break
      case ParserState.Close:
      case ParserState.Done:
        // Close-delimited and finished bodies carry no framing metadata to bound.
        break
    }
    if (limit === 0) throw new Error(`${this.state} metadata limit exceeded`)
    return Math.min(available, limit)
  }

  private append(bytes: Uint8Array): void {
    const kept = this.pending.length
    if (kept === 0) {
      // Pending bytes must be fixed and unshared; a fixed caller view is decoded in place.
      this.pending = isSpecialBacking(bytes.buffer) ? new Uint8Array(bytes) : bytes
      return
    }
    const owned = this.pending.buffer === this.store.buffer
    if (!owned || this.pending.byteOffset + kept + bytes.length > this.store.length)
      this.moveToStore(kept + bytes.length)
    const start = this.pending.byteOffset
    this.store.set(bytes, start + kept)
    this.pending = this.store.subarray(start, start + kept + bytes.length)
  }

  /** A short unfinished line must not retain a caller's or a coalesced body's backing buffer. */
  private retain(): void {
    const length = this.pending.length
    if (length === 0) {
      this.pending = this.store = EMPTY
      return
    }
    if (this.pending.buffer !== this.store.buffer || this.store.length > storeCeiling(length))
      this.moveToStore(length)
  }

  /** Moves `pending` to the front of owned storage with room for `size` bytes. */
  private moveToStore(size: number): void {
    // Leaving at least `size` bytes free keeps fragmented metadata linear; metadata ceilings
    // bound `size`, so the store never exceeds twice the largest ceiling.
    const capacity = this.store.length
    const store =
      capacity >= size * 2 && capacity <= storeCeiling(size)
        ? this.store
        : new Uint8Array(Math.max(size * 2, MIN_STORE_BYTES))
    store.set(this.pending)
    this.pending = store.subarray(0, this.pending.length)
    this.store = store
  }

  private consume(count: number): void {
    this.pending = this.pending.subarray(count)
    this.scanned = 0
  }

  /** The guest closed the connection. */
  end(): void {
    if (this.state === ParserState.Done) return
    if (this.state === ParserState.Close) return this.finish()
    this.fail(
      this.state === ParserState.Head
        ? "the server closed the connection without a response"
        : "the server closed the connection mid-response",
    )
  }

  private process(): void {
    for (;;) {
      const progressed = this.step()
      if (!progressed || this.state === ParserState.Done) return
    }
  }

  /** Handles what it can in the current state; false when more bytes are needed. */
  private step(): boolean {
    switch (this.state) {
      case ParserState.Head:
        return this.parseHead()
      case ParserState.Length:
        return this.passBody()
      case ParserState.Close:
        return this.passBody()
      case ParserState.ChunkSize:
        return this.parseChunkSize()
      case ParserState.ChunkData:
        return this.passBody()
      case ParserState.ChunkCrlf:
        return this.skipCrlf()
      case ParserState.Trailers:
        return this.skipTrailers()
      case ParserState.Done:
        return false
    }
  }

  /** What `find` gives for the unfinished metadata, or -1 when more bytes are needed. */
  private metadataEnd(limit: number, find: typeof indexOfCrlf, delimiterBytes: number): number {
    const bytes = this.pending.subarray(0, limit)
    // Resume after bytes already searched; a delimiter may straddle the previous end.
    const from = Math.max(0, this.scanned - delimiterBytes + 1)
    const end = find(bytes, from)
    if (end >= 0) return end
    this.scanned = bytes.length
    if (this.pending.length > limit) throw new Error(`${this.state} metadata limit exceeded`)
    return -1
  }

  private parseHead(): boolean {
    const end = this.metadataEnd(MAX_HEAD_BYTES, endOfHead, HEAD_END_BYTES)
    if (end < 0) return false
    const lines = lettersOf(this.pending.subarray(0, end)).split(HEAD_LINE_END)
    this.consume(end)
    // The blank line, and what is after its end.
    const [statusLine = "", ...headerLines] = lines.slice(0, -2)
    const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine)
    if (!match) throw new Error(`malformed status line: ${JSON.stringify(statusLine.slice(0, 80))}`)
    const status = Number(match[1])
    const statusText = match[2] ?? ""
    if (!HTTP_FIELD_VALUE.test(statusText))
      throw new Error(`malformed status line: ${JSON.stringify(statusLine.slice(0, 80))}`)
    const headers: [string, string][] = []
    for (const line of headerLines) {
      const colon = line.indexOf(":")
      const name = line.slice(0, colon)
      const value = line.slice(colon + 1)
      if (colon <= 0 || !HTTP_TOKEN.test(name) || !HTTP_FIELD_VALUE.test(value))
        throw new Error("malformed response header")
      headers.push([name.toLowerCase(), value.replace(/^[ \t]+|[ \t]+$/g, "")])
    }
    // Interim responses (100 Continue, 103 Early Hints) precede the real one.
    if (status >= 100 && status < 200 && status !== 101) return true
    this.sink.head({ status, statusText, headers })
    this.state = this.bodyFraming(status, headers)
    if (this.state === ParserState.Done) this.finish()
    return true
  }

  private bodyFraming(status: number, headers: [string, string][]): State {
    if (this.isHead || NO_BODY.has(status) || status < 200) return ParserState.Done
    const get = (name: string) => headers.find(([n]) => n === name)?.[1]
    if (get("transfer-encoding")?.toLowerCase().includes("chunked")) return ParserState.ChunkSize
    const length = get("content-length")
    if (length === undefined) return ParserState.Close
    this.remaining = Number(length)
    if (!Number.isSafeInteger(this.remaining) || this.remaining < 0)
      throw new Error(`bad content-length: ${length}`)
    return this.remaining === 0 ? ParserState.Done : ParserState.Length
  }

  /** Passes body bytes through: all of them (until close), or up to `remaining`. */
  private passBody(): boolean {
    if (this.pending.length === 0) return false
    const bounded = this.state !== ParserState.Close
    const count = bounded ? Math.min(this.remaining, this.pending.length) : this.pending.length
    this.sink.data(this.pending.slice(0, count))
    this.consume(count)
    if (!bounded) return false
    this.remaining -= count
    if (this.remaining > 0) return false
    if (this.state === ParserState.ChunkData) this.state = ParserState.ChunkCrlf
    else this.finish()
    return true
  }

  private parseChunkSize(): boolean {
    const eol = this.metadataEnd(MAX_CHUNK_LINE_BYTES, indexOfCrlf, CRLF_BYTES)
    if (eol < 0) return false
    const line = decoder.decode(this.pending.subarray(0, eol))
    this.consume(eol + 2)
    const token = line.split(";", 1)[0]!.trim()
    const size = /^[0-9a-f]+$/i.test(token) ? Number.parseInt(token, 16) : NaN
    if (!Number.isSafeInteger(size))
      throw new Error(`bad chunk size: ${JSON.stringify(line.slice(0, 40))}`)
    this.remaining = size
    this.state = size === 0 ? ParserState.Trailers : ParserState.ChunkData
    return true
  }

  private skipCrlf(): boolean {
    if (this.pending.length < 2) return false
    if (this.pending[0] !== CR || this.pending[1] !== LF)
      throw new Error("bad chunk terminator: expected CRLF")
    this.consume(2)
    this.state = ParserState.ChunkSize
    return true
  }

  private skipTrailers(): boolean {
    const eol = this.metadataEnd(MAX_TRAILER_BYTES - this.trailerBytes, indexOfCrlf, CRLF_BYTES)
    if (eol < 0) return false
    this.trailerBytes += eol + 2
    this.consume(eol + 2)
    if (eol === 0) this.finish()
    return true
  }

  private finish(): void {
    this.state = ParserState.Done
    this.pending = this.store = EMPTY
    this.scanned = 0
    this.sink.end()
  }

  private fail(message: string): void {
    if (this.state === ParserState.Done) return
    this.state = ParserState.Done
    this.pending = this.store = EMPTY
    this.scanned = 0
    this.sink.error(message)
  }
}

/** Largest store a `size`-byte tail may keep, so a short line does not pin a long head's. */
function storeCeiling(size: number): number {
  return Math.max(size, MIN_STORE_BYTES) * 8
}

function isSpecialBacking(buffer: ArrayBufferLike): boolean {
  return (
    Reflect.get(buffer, "resizable") === true ||
    Object.prototype.toString.call(buffer) === "[object SharedArrayBuffer]"
  )
}

function indexOfCrlf(bytes: Uint8Array, from: number): number {
  for (let i = from; i + 1 < bytes.length; i++) if (bytes[i] === CR && bytes[i + 1] === LF) return i
  return -1
}

/** Where the body begins: after the first blank line. */
function endOfHead(bytes: Uint8Array, from: number): number {
  for (let lf = bytes.indexOf(LF, from); lf >= 0; lf = bytes.indexOf(LF, lf + 1)) {
    const blank = bytes[lf + 1] === CR ? lf + 2 : lf + 1
    if (bytes[blank] === LF) return blank + 1
  }
  return -1
}
