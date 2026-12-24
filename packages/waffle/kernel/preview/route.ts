/** The way from the page to one server in here, as `RuntimeNetwork.resolveListener` gives it. */
import { HttpMethod } from "../../browser/net/net-constants.ts"
import {
  type PreviewRequest,
  ResponseParser,
  type ResponseSink,
  serializeRequest,
} from "../../browser/net/http1.ts"
import type { ConnectionSink } from "../../preview/connection.ts"
import type { RuntimeNetworkListenerRoute } from "../page/types/network.ts"
import type { Outside } from "../sockets/outside.ts"
import { isThere, Line, type Listener } from "./line.ts"

/**
 * Leads to this listener and to no other. Once it has closed, `request` answers false and `connect` null, also when another
 * server has the port by then. It reaches only the sockets of this system, never a port of the computer.
 */
export function routeTo(outside: Outside, listener: Listener): RuntimeNetworkListenerRoute {
  return Object.freeze({
    request(request, sink, options = {}) {
      const { signal, host = `localhost:${listener.port}` } = options
      // What belongs to the caller is read before the look, because reading it can run code that ends the listener.
      const isHead = request.method.toUpperCase() === HttpMethod.Head
      const bytes = serializeRequest(copyOf(request), host)
      const told = responsesTo(sink)
      if (!isThere(outside, listener)) return false
      if (!signal?.aborted) send(outside, listener, { bytes, isHead, signal }, told)
      return true
    },
    connect(sink) {
      const told = bytesTo(sink)
      if (!isThere(outside, listener)) return null
      const line = new Line(outside, listener, told)
      return { write: (bytes) => line.write(bytes), close: () => line.close() }
    },
  } satisfies RuntimeNetworkListenerRoute)
}

const copyOf = ({ method, target, headers, body }: PreviewRequest): PreviewRequest => ({
  method,
  target,
  headers,
  body,
})
const bytesTo = (sink: ConnectionSink): ConnectionSink => ({
  data: sink.data.bind(sink),
  end: sink.end.bind(sink),
  error: sink.error.bind(sink),
})
const responsesTo = (sink: ResponseSink): ResponseSink => ({
  head: sink.head.bind(sink),
  ...bytesTo(sink),
})

interface Asked {
  readonly bytes: Uint8Array
  readonly isHead: boolean
  readonly signal: AbortSignal | undefined
}
/** Sends one request, and tells `sink` of the answer. An abort resets the connection, and the sink hears nothing more. */
function send(
  outside: Outside,
  listener: Listener,
  { bytes, isHead, signal }: Asked,
  sink: ResponseSink,
): void {
  let taken: void | Promise<unknown> = undefined
  let isGivenUp = false
  const abort = (): void => {
    isGivenUp = true
    line.cancel()
  }
  const leave = (): void => signal?.removeEventListener("abort", abort)
  // The sink may give up while the parser still goes through the bytes that it has.
  const parser = new ResponseParser(
    {
      head(head) {
        if (!isGivenUp) sink.head(head)
      },
      data(chunk) {
        if (isGivenUp) return
        const receipt = sink.data(chunk)
        if (receipt) taken = Promise.all([taken, receipt])
      },
      end() {
        leave()
        // The server may have answered without reading all of the request.
        line.release()
        if (!isGivenUp) sink.end()
      },
      error(message) {
        leave()
        line.cancel()
        if (!isGivenUp) sink.error(message)
      },
    },
    isHead,
  )
  const line = new Line(outside, listener, {
    async data(chunk) {
      parser.push(chunk)
      await taken
      // Else each piece would keep the one before it.
      taken = undefined
    },
    end: () => parser.end(),
    error(message) {
      leave()
      sink.error(message)
    },
  })
  signal?.addEventListener("abort", abort, { once: true })
  line.write(bytes)
}
