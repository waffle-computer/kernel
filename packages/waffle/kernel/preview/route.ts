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
import type { Server } from "../sockets/tables.ts"
import { Closing, Line } from "./line.ts"

/**
 * Leads to this listener and to no other. Once it has closed, `request` answers false and `connect` null, also when another
 * server has the port by then. It reaches only the sockets of this system, never a port of the computer.
 */
export function routeTo(outside: Outside, listener: Server): RuntimeNetworkListenerRoute {
  const closing = new Closing()
  return Object.freeze({
    request(request, sink, options = {}) {
      const { signal, host = `localhost:${listener.port}` } = options
      // What belongs to the caller is read before the look, because reading it can run code that ends the listener.
      const isHead = request.method.toUpperCase() === HttpMethod.Head
      const bytes = serializeRequest(copyOf(request), host)
      const told = responsesTo(sink)
      if (!outside.isListening(listener)) return false
      if (!signal?.aborted) send(outside, listener, { bytes, isHead, signal }, told)
      return true
    },
    connect(sink, { signal }) {
      const told = bytesTo(sink)
      if (!outside.isListening(listener)) return null
      const line = new Line(outside, listener, told, signal, closing)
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
  listener: Server,
  { bytes, isHead, signal }: Asked,
  sink: ResponseSink,
): void {
  let taken: void | Promise<unknown> = undefined
  // The sink may give up while the parser still goes through the bytes that it has.
  const parser = new ResponseParser(
    {
      head(head) {
        if (!signal?.aborted) sink.head(head)
      },
      data(chunk) {
        if (signal?.aborted) return
        const receipt = sink.data(chunk)
        if (receipt) taken = Promise.all([taken, receipt])
      },
      end() {
        // The server may have answered without reading all of the request.
        line.release()
        if (!signal?.aborted) sink.end()
      },
      error(message) {
        line.cancel()
        if (!signal?.aborted) sink.error(message)
      },
    },
    isHead,
  )
  const received: ConnectionSink = {
    async data(chunk) {
      parser.push(chunk)
      await taken
      // Else each piece would keep the one before it.
      taken = undefined
    },
    end: () => parser.end(),
    error: sink.error,
  }
  const line = new Line(outside, listener, received, signal)
  void line.write(bytes)
}
