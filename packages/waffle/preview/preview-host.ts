import type { ConnectionSink, PreviewConnection, PreviewSink } from "./connection.js"
import {
  isBodylessHttpResponse,
  serializeUpgrade,
  validateHeaderPairs,
  validateRequestHeaders,
  type ResponseHead,
} from "../browser/net/http1.js"
import type { PreviewServer } from "./preview.js"
import { HttpMethod } from "../browser/net/net-constants.js"
import { isPreviewFramingHeader, PreviewFrame } from "./preview-protocol.js"
import { outletOf } from "../core/control/outlet.js"
import { NodeKinds } from "../core/node-kinds.js"

const DEFAULT_HEAD_TIMEOUT_MS = 180_000
/** One piece of a body waits for its reader. */
const AHEAD = 1

export interface PreviewHostOptions {
  port: number
  signal?: AbortSignal
  /** Hang cap waiting for final response headers (ms). Default 180_000; 0 disables. */
  headTimeoutMs?: number
}

/** @public Private control-plane grant. Never send this to the preview application. */
export interface PreviewHostAuthorization {
  readonly owner: string
  readonly port: number
  readonly origin: string
  readonly capability: string
}

/** @public Waffle serializes this head before forwarding later socket data. */
export interface PreviewSocketRequest {
  url: string
  method: string
  headers: [string, string][]
}

/** Host adapters authenticate their owner connection before installing this grant. */
export interface PreviewHostRelay extends PreviewHostDispatcher {
  readonly authorization: PreviewHostAuthorization
  readonly origin: string
  readonly closed: boolean
  fetch(authorization: unknown, request: Request): Promise<Response>
  /** Opens an upgrade with its guest-view request head already written. */
  connect(
    authorization: unknown,
    request: PreviewSocketRequest,
    sink: ConnectionSink,
  ): PreviewConnection | null
  close(): void
}

/** @public One request on an authenticated host-owner session; body buffers are transferable. */
export type PreviewHostOpen =
  | {
      type: "http"
      authorization: PreviewHostAuthorization
      url: string
      method: string
      headers: [string, string][]
      body: ArrayBuffer | null
    }
  | ({ type: "socket"; authorization: PreviewHostAuthorization } & PreviewSocketRequest)

/**
 * @public One pull acknowledges one HTTP body chunk of the output. Socket data carries trailing upgrade bytes and later TCP
 * bytes.
 */
export type PreviewHostInput =
  | { type: typeof PreviewFrame.Pull }
  | { type: typeof PreviewFrame.Data; chunk: Uint8Array<ArrayBuffer> }
  | { type: typeof PreviewFrame.End }

/** @public One pull acknowledges one data input of a socket, in their order: the server has room for the next one. */
export type PreviewHostOutput =
  | { type: typeof PreviewFrame.Pull }
  | { type: typeof PreviewFrame.Accepted }
  | {
      type: typeof PreviewFrame.Head
      status: number
      statusText: string
      headers: [string, string][]
    }
  | { type: typeof PreviewFrame.Data; chunk: Uint8Array<ArrayBuffer> }
  | { type: typeof PreviewFrame.End }
  | { type: typeof PreviewFrame.Error; message: string }

/** The producer's authenticated native transport adapts each exchange to its own framing. */
export interface PreviewHostExchange {
  postMessage(message: PreviewHostOutput, transfer?: ArrayBuffer[]): void
  onmessage: ((message: PreviewHostInput) => void) | null
  close(): void
}

/** @public One exchange per HTTP request or raw upgraded connection. */
export interface PreviewHostDispatcher {
  dispatch(open: PreviewHostOpen, exchange: PreviewHostExchange): Promise<void>
}

interface ActiveConnection {
  connection: PreviewConnection | null
  sink: ConnectionSink
  closed: boolean
}

function rootOrigin(input: string): string {
  const url = new URL(input)
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new TypeError("Preview host requires an HTTP(S) root origin")
  // The address of a document from a text, or of an empty one, has no origin. The document has that of its creator.
  if (url.origin === globalThis.origin || url.origin === globalThis.location?.origin)
    throw new TypeError("A preview cannot have the origin of the page that owns the runtime")
  return url.origin
}

function authorized(input: unknown, grant: PreviewHostAuthorization): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    "owner" in input &&
    input.owner === grant.owner &&
    "port" in input &&
    input.port === grant.port &&
    "origin" in input &&
    input.origin === grant.origin &&
    "capability" in input &&
    input.capability === grant.capability
  )
}

function requestURL(input: string, origin: string): URL {
  const url = new URL(input)
  if (url.protocol === "ws:") url.protocol = "http:"
  if (url.protocol === "wss:") url.protocol = "https:"
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new TypeError("Preview request requires an HTTP(S) protocol")
  if (url.origin !== origin || url.username || url.password)
    throw new TypeError("Preview request does not match its bound origin")
  return url
}

interface RelayRequest {
  url: string
  method: string
  headers: [string, string][]
  body: Uint8Array | null
  signal: AbortSignal
}

interface RelayResponse {
  head: ResponseHead
  body: ReadableStream<Uint8Array<ArrayBuffer>> | null
}

type ReadResponse = (authorization: unknown, request: RelayRequest) => Promise<RelayResponse>

function upgradeHeaders(
  headers: [string, string][],
  originPort: (origin: string) => number | undefined,
): [string, string][] {
  const hosts = headers.filter(([name]) => name.toLowerCase() === "host")
  const origins = headers.filter(([name]) => name.toLowerCase() === "origin")
  if (hosts.length > 1 || origins.length > 1)
    throw new TypeError("Duplicate preview upgrade authority")
  const source = origins[0]
  if (!source) return headers
  const port = originPort(source[1])
  if (port === undefined) throw new TypeError("Unauthorized preview upgrade Origin")
  const rest = headers.filter(([name]) => name.toLowerCase() !== "origin")
  const translated: [string, string][] = [["Origin", `http://localhost:${port}`]]
  return translated.concat(rest)
}

function responseHead(head: ResponseHead): ResponseHead {
  if (
    head.status < 200 ||
    head.status > 599 ||
    !Number.isInteger(head.status) ||
    !/^[\t\x20-\x7e\x80-\xff]*$/.test(head.statusText)
  )
    throw new TypeError("Invalid preview HTTP response status")
  const headers = validateHeaderPairs(head.headers).filter(
    ([name]) => !isPreviewFramingHeader(name),
  )
  return { status: head.status, statusText: head.statusText, headers }
}

function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function toBodyChunk(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError("Preview request body chunk must be binary data")
}

async function drainReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ readonly chunks: readonly Uint8Array[]; readonly total: number }> {
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const step = await reader.read()
    if (step.done) return { chunks, total }
    const chunk = toBodyChunk(step.value)
    chunks.push(chunk)
    total += chunk.byteLength
  }
}

async function raceAbort<T>(
  start: () => Promise<T>,
  requestSignal: AbortSignal,
  lifetimeSignal: AbortSignal,
): Promise<T> {
  let abortError: Error | undefined
  const aborted = Promise.withResolvers<never>()
  void aborted.promise.catch(() => {})
  const onAbort = (error: Error) => {
    if (abortError) return
    abortError = error
    aborted.reject(error)
  }
  const onRequestAbort = () =>
    onAbort(new Error("Preview request aborted", { cause: requestSignal.reason }))
  const onLifetimeAbort = () => onAbort(new Error("Preview host relay closed"))
  requestSignal.addEventListener("abort", onRequestAbort, { once: true })
  lifetimeSignal.addEventListener("abort", onLifetimeAbort, { once: true })
  try {
    if (requestSignal.aborted) onRequestAbort()
    else if (lifetimeSignal.aborted) onLifetimeAbort()
    if (abortError) throw abortError
    const work = start()
    void work.catch(() => {})
    const result = await Promise.race([aborted.promise, work])
    if (abortError) throw abortError
    return result
  } finally {
    requestSignal.removeEventListener("abort", onRequestAbort)
    lifetimeSignal.removeEventListener("abort", onLifetimeAbort)
  }
}

async function readRequestBody(
  stream: ReadableStream<Uint8Array>,
  requestSignal: AbortSignal,
  lifetimeSignal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  try {
    const drained = await raceAbort(() => drainReader(reader), requestSignal, lifetimeSignal)
    return concatChunks(drained.chunks, drained.total)
  } catch (error) {
    // The body stays locked, so nobody else can cancel it.
    void reader.cancel(error).catch(() => {})
    throw error
  }
}

async function readOpaqueRequestBody(
  request: Request,
  requestSignal: AbortSignal,
  lifetimeSignal: AbortSignal,
): Promise<Uint8Array> {
  const buffer = await raceAbort(() => request.arrayBuffer(), requestSignal, lifetimeSignal)
  return new Uint8Array(buffer)
}

function tryPost(
  exchange: PreviewHostExchange,
  message: PreviewHostOutput,
  transfer?: ArrayBuffer[],
): boolean {
  try {
    if (transfer === undefined) exchange.postMessage(message)
    else exchange.postMessage(message, transfer)
    return true
  } catch {
    return false
  }
}

function tryClose(exchange: PreviewHostExchange): void {
  try {
    exchange.close()
  } catch {}
}

function postSocketMessage(exchange: PreviewHostExchange, message: PreviewHostOutput): boolean {
  return tryPost(
    exchange,
    message,
    message.type === PreviewFrame.Data ? [message.chunk.buffer] : [],
  )
}

function closeConnection(connection: PreviewConnection | null): void {
  try {
    connection?.close()
  } catch {}
}

function writeUpgradeHead(
  connection: PreviewConnection | null,
  head: Uint8Array,
): PreviewConnection | null {
  try {
    void connection?.write(head)
    return connection
  } catch (error) {
    closeConnection(connection)
    throw error
  }
}

/** The router calls this lazily; it opens only its existing virtual network connections. */
export function createPreviewHostRelay(
  server: PreviewServer,
  owner: string,
  options: PreviewHostOptions & { origin: string; originPort(origin: string): number | undefined },
): PreviewHostRelay {
  const port = options.port
  const signal = options.signal
  const headTimeoutMs = options.headTimeoutMs ?? DEFAULT_HEAD_TIMEOUT_MS
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new TypeError("Invalid preview port")
  if (typeof headTimeoutMs !== "number" || !Number.isFinite(headTimeoutMs) || headTimeoutMs < 0)
    throw new TypeError("Invalid preview head timeout")
  signal?.throwIfAborted()
  const origin = rootOrigin(options.origin)
  const authorization = Object.freeze({
    owner,
    port,
    origin,
    capability: crypto.randomUUID(),
  })
  const active = new Set<ActiveConnection>()
  const activeRequests = new Set<() => void>()
  const lifetime = new AbortController()
  let closed = false

  function check(input: unknown, url: string): URL {
    if (closed) throw new Error("Preview host relay is closed")
    if (!authorized(input, authorization)) throw new TypeError("Unauthorized preview host relay")
    return requestURL(url, origin)
  }

  function finish(item: ActiveConnection, error?: string): void {
    if (item.closed) return
    item.closed = true
    active.delete(item)
    const errors: unknown[] = []
    try {
      item.connection?.close()
    } catch (failure) {
      errors.push(failure)
    }
    try {
      if (error !== undefined) item.sink.error(error)
      else item.sink.end()
    } catch (failure) {
      errors.push(failure)
    }
    if (errors.length) throw new AggregateError(errors, "Preview connection retirement failed")
  }

  function open(input: unknown, url: string, sink: ConnectionSink): PreviewConnection | null {
    check(input, url)
    const item: ActiveConnection = { connection: null, sink, closed: false }
    active.add(item)
    try {
      item.connection = server.connect(
        authorization.port,
        {
          data: (bytes) => (item.closed ? undefined : sink.data(bytes)),
          end: () => finish(item),
          error: (message) => finish(item, message),
        },
        { signal: lifetime.signal },
      )
    } catch (error) {
      finish(item, String(error))
      throw error
    }
    if (!item.connection) {
      active.delete(item)
      return null
    }
    if (item.closed) item.connection.close()
    return {
      write(bytes) {
        if (item.closed || !item.connection) return Promise.resolve()
        return item.connection.write(bytes)
      },
      close: () => finish(item),
    }
  }

  function connect(
    input: unknown,
    request: PreviewSocketRequest,
    sink: ConnectionSink,
  ): PreviewConnection | null {
    const url = check(input, request.url)
    const headers = upgradeHeaders(validateRequestHeaders(request.headers), options.originPort)
    const head = serializeUpgrade(
      { method: request.method, target: url.pathname + url.search, headers },
      `localhost:${authorization.port}`,
    )
    return writeUpgradeHead(open(input, request.url, sink), head)
  }

  async function fetchResponse(input: unknown, request: Request): Promise<Response> {
    check(input, request.url)
    request.signal.throwIfAborted()
    const method = typeof request.method === "string" ? request.method.toUpperCase() : ""
    const isBodylessMethod = method === HttpMethod.Get || method === HttpMethod.Head
    const requestBody = request.body
    if (isBodylessMethod && requestBody !== null && requestBody !== undefined)
      throw new TypeError("Preview GET/HEAD requests cannot have a body")
    if (request.bodyUsed) throw new TypeError("Preview request body has already been used")
    let body: Uint8Array | null = null
    if (requestBody !== null && requestBody !== undefined)
      body = await readRequestBody(requestBody, request.signal, lifetime.signal)
    else if (requestBody === undefined && !isBodylessMethod)
      body = await readOpaqueRequestBody(request, request.signal, lifetime.signal)
    const result = await readResponse(input, {
      url: request.url,
      method: request.method,
      headers: Array.from(request.headers),
      body,
      signal: request.signal,
    })
    try {
      return new Response(result.body, result.head)
    } catch (error) {
      void result.body?.cancel().catch(() => {})
      throw error
    }
  }

  function readResponse(input: unknown, request: RelayRequest): Promise<RelayResponse> {
    const url = check(input, request.url)
    request.signal.throwIfAborted()
    const method = typeof request.method === "string" ? request.method.toUpperCase() : ""
    if ((method === HttpMethod.Get || method === HttpMethod.Head) && request.body !== null)
      throw new TypeError("Preview GET/HEAD requests cannot have a body")
    const outcome = Promise.withResolvers<RelayResponse>()
    const transportAbort = new AbortController()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    let finished = false
    let resolved = false
    let streamHandedOut = false
    let credit: ReturnType<typeof Promise.withResolvers<void>> | undefined
    let headTimer: ReturnType<typeof setTimeout> | undefined
    const clearHeadTimer = () => {
      if (headTimer === undefined) return
      clearTimeout(headTimer)
      headTimer = undefined
    }
    const resume = () => {
      credit?.resolve()
      credit = undefined
    }
    const cleanup = () => {
      finished = true
      letGo()
      clearHeadTimer()
      resume()
      request.signal.removeEventListener("abort", onRequestAbort)
      activeRequests.delete(retire)
    }
    const abortTransport = () => {
      cleanup()
      if (!transportAbort.signal.aborted) transportAbort.abort()
    }
    const fail = (error: Error) => {
      if (finished) return
      abortTransport()
      if (streamHandedOut) controller.error(error)
      if (!resolved) outcome.reject(error)
    }
    const onRequestAbort = () =>
      fail(new Error("Preview request aborted", { cause: request.signal.reason }))
    const retire = () => fail(new Error("Preview host relay closed"))
    const { output, letGo } = outletOf(
      {
        start: (value) => void (controller = value),
        pull: resume,
        cancel: () => {
          if (!finished) abortTransport()
        },
      },
      AHEAD,
    )
    const sink: PreviewSink = {
      head: (head) => {
        if (finished) return
        clearHeadTimer()
        let validated: ResponseHead
        try {
          validated = responseHead(head)
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)))
          return
        }
        const bodyless = isBodylessHttpResponse(method, validated.status)
        resolved = true
        streamHandedOut = !bodyless
        outcome.resolve({ head: validated, body: bodyless ? null : output })
      },
      data: (chunk) => {
        if (finished || !streamHandedOut) return
        controller.enqueue(chunk)
        if ((controller.desiredSize ?? 0) > 0) return
        credit ??= Promise.withResolvers<void>()
        return credit.promise
      },
      end: () => {
        if (finished) return
        if (!resolved) {
          fail(new Error("the server closed the connection without a response"))
          return
        }
        if (streamHandedOut) controller.close()
        cleanup()
      },
      error: (message) => fail(new Error(message)),
    }
    activeRequests.add(retire)
    request.signal.addEventListener("abort", onRequestAbort, { once: true })
    if (headTimeoutMs > 0) {
      headTimer = setTimeout(() => {
        fail(new Error("Preview server timed out waiting for response headers"))
      }, headTimeoutMs)
    }
    try {
      const accepted = server.request(
        authorization.port,
        {
          method: request.method,
          target: url.pathname + url.search,
          headers: request.headers,
          body: request.body,
        },
        sink,
        { signal: transportAbort.signal, host: url.host },
      )
      if (!accepted) fail(new Error(`No preview server on port ${authorization.port}`))
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)))
    }
    return outcome.promise
  }

  function close(): void {
    if (closed) return
    closed = true
    signal?.removeEventListener("abort", close)
    const errors: unknown[] = []
    for (const item of active) {
      try {
        finish(item, "Preview host relay closed")
      } catch (error) {
        errors.push(error)
      }
    }
    for (const retire of Array.from(activeRequests)) {
      try {
        retire()
      } catch (error) {
        errors.push(error)
      }
    }
    lifetime.abort()
    if (errors.length) throw new AggregateError(errors, "Preview host retirement failed")
  }
  signal?.addEventListener("abort", close, { once: true })
  const relay: PreviewHostRelay = {
    authorization,
    origin,
    get closed() {
      return closed
    },
    fetch: fetchResponse,
    connect,
    close,
    dispatch: (open, exchange) =>
      dispatchPreviewHost(relay, open, exchange, lifetime.signal, readResponse),
  }
  return relay
}

async function dispatchPreviewHost(
  relay: PreviewHostRelay,
  open: PreviewHostOpen,
  exchange: PreviewHostExchange,
  lifetime: AbortSignal,
  readResponse: ReadResponse,
): Promise<void> {
  try {
    lifetime.throwIfAborted()
    switch (open.type) {
      case NodeKinds.SOCKET:
        await dispatchSocket(relay, open, exchange, lifetime)
        break
      case "http":
        await dispatchHTTP(readResponse, open, exchange, lifetime)
        break
      default: {
        const unexpected: never = open
        throw new TypeError(`Invalid preview relay open: ${String(unexpected)}`)
      }
    }
  } catch (error) {
    tryPost(exchange, {
      type: PreviewFrame.Error,
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    exchange.onmessage = null
    tryClose(exchange)
  }
}

async function dispatchHTTP(
  readResponse: ReadResponse,
  open: PreviewHostOpen & { type: "http" },
  exchange: PreviewHostExchange,
  lifetime: AbortSignal,
): Promise<void> {
  const cancelled = new AbortController()
  let acknowledge = () => {}
  let body: ReadableStream<Uint8Array<ArrayBuffer>> | null = null
  let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined
  const abort = () => {
    cancelled.abort()
    acknowledge()
  }
  lifetime.addEventListener("abort", abort, { once: true })
  exchange.onmessage = (message) => {
    if (!message || typeof message !== "object") {
      abort()
      return
    }
    if (message.type === PreviewFrame.Pull) acknowledge()
    else abort()
  }
  try {
    if (open.body !== null && !(open.body instanceof ArrayBuffer))
      throw new TypeError("Invalid preview HTTP body")
    const result = await readResponse(open.authorization, {
      url: open.url,
      method: open.method,
      headers: open.headers,
      body: open.body === null ? null : new Uint8Array(open.body),
      signal: cancelled.signal,
    })
    body = result.body
    cancelled.signal.throwIfAborted()
    if (!tryPost(exchange, { type: PreviewFrame.Accepted })) return
    if (
      !tryPost(exchange, {
        type: PreviewFrame.Head,
        ...result.head,
      })
    )
      return
    reader = body?.getReader()
    const completed = await sendBody(reader, exchange, cancelled.signal, (ready) => {
      acknowledge = ready
    })
    if (completed) tryPost(exchange, { type: PreviewFrame.End })
  } finally {
    cancelled.abort()
    lifetime.removeEventListener("abort", abort)
    try {
      await (reader ? reader.cancel() : body?.cancel())
    } catch {}
  }
}

async function sendBody(
  reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined,
  exchange: PreviewHostExchange,
  signal: AbortSignal,
  ready: (acknowledge: () => void) => void,
): Promise<boolean> {
  if (!reader) return true
  // One error handler per response. A reset releases the current pull so read() reports the
  // error, including if it happened just before we installed that pull. FIN still needs credit.
  let failed = false
  let resume = () => {}
  void reader.closed.catch(() => {
    failed = true
    resume()
  })
  for (;;) {
    signal.throwIfAborted()
    const chunk = await reader.read()
    signal.throwIfAborted()
    if (chunk.done) return true
    const pulled = Promise.withResolvers<void>()
    resume = pulled.resolve
    ready(pulled.resolve)
    if (!tryPost(exchange, { type: PreviewFrame.Data, chunk: chunk.value }, [chunk.value.buffer]))
      return false
    if (!failed) await pulled.promise
  }
}

function dispatchSocket(
  relay: PreviewHostRelay,
  open: PreviewHostOpen & { type: "socket" },
  exchange: PreviewHostExchange,
  lifetime: AbortSignal,
): Promise<void> {
  const outcome = Promise.withResolvers<void>()
  let connection: PreviewConnection | null = null
  let ready = false
  let ended = false
  let settled = false
  const pending: PreviewHostOutput[] = []
  const settleResolve = () => {
    if (settled) return
    settled = true
    outcome.resolve()
  }
  const fail = (error: unknown) => {
    if (settled) return
    settled = true
    ended = true
    pending.length = 0
    lifetime.removeEventListener("abort", abort)
    const activeConnection = connection
    connection = null
    closeConnection(activeConnection)
    outcome.reject(error)
  }
  const send = (message: PreviewHostOutput) => {
    if (settled) return
    if (!ready) {
      pending.push(message)
      return
    }
    if (!postSocketMessage(exchange, message))
      fail(new Error("Preview socket exchange post failed"))
  }
  const finish = (message: PreviewHostOutput) => {
    if (ended) return
    ended = true
    lifetime.removeEventListener("abort", abort)
    send(message)
    const activeConnection = connection
    connection = null
    closeConnection(activeConnection)
    if (ready) settleResolve()
  }
  const abort = () => finish({ type: PreviewFrame.Error, message: "Preview host relay closed" })
  const pull = () => {
    if (!ended) send({ type: PreviewFrame.Pull })
  }
  exchange.onmessage = (message) => {
    if (ended) return
    if (!message || typeof message !== "object") {
      finish({ type: PreviewFrame.Error, message: "Invalid preview socket input" })
      return
    }
    if (message.type === PreviewFrame.End) finish({ type: PreviewFrame.End })
    else if (message.type === PreviewFrame.Data && message.chunk instanceof Uint8Array)
      void connection?.write(message.chunk).then(pull, pull)
    else finish({ type: PreviewFrame.Error, message: "Invalid preview socket input" })
  }
  lifetime.addEventListener("abort", abort, { once: true })
  try {
    connection = relay.connect(open.authorization, open, {
      data: (bytes) => {
        if (!ended) send({ type: PreviewFrame.Data, chunk: bytes.slice() })
      },
      end: () => finish({ type: PreviewFrame.End }),
      error: (message) => finish({ type: PreviewFrame.Error, message }),
    })
    if (!connection) throw new Error("No preview server is listening")
    if (!tryPost(exchange, { type: PreviewFrame.Accepted })) {
      fail(new Error("Preview socket exchange post failed"))
      return outcome.promise
    }
    for (let i = 0; i < pending.length; i++) {
      if (!postSocketMessage(exchange, pending[i]!)) {
        fail(new Error("Preview socket exchange post failed"))
        return outcome.promise
      }
    }
    pending.length = 0
    ready = true
    if (ended) {
      const activeConnection = connection
      connection = null
      closeConnection(activeConnection)
      settleResolve()
    }
  } catch (error) {
    fail(error)
  }
  return outcome.promise
}
