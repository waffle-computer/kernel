import type { TcpFlow } from "./tcp-flow.js"
import { RelayConnectError, type TcpRemote, type TcpStream } from "./tcp-protocol.js"

export function clientFlow(
  flow: TcpFlow,
  remote: TcpRemote,
  signal: AbortSignal,
  session?: AbortSignal,
) {
  let readEnded = false
  let discarding = false
  let finRequested = false
  let readController: ReadableStreamDefaultController<Uint8Array>
  let writeController: WritableStreamDefaultController
  const failure = () => (signal.aborted ? signal.reason : new RelayConnectError("ECONNRESET"))
  const giveUp = () => flow.abort(failure(), 1)
  const abort = () => {
    void giveUp().catch(() => {})
  }
  const lose = () => {
    void flow.reset(failure(), 1).catch(() => {})
  }
  /**
   * Ends the readable once the program has everything that arrived. An error drops the chunks a
   * stream still queues, so then the read behind them ends it instead.
   */
  const endReader = () => {
    if (readEnded || readController.desiredSize !== 0) return
    readEnded = true
    if (flow.endsInOrder) readController.close()
    else readController.error(failure())
  }
  const write = async (bytes: Uint8Array) => {
    try {
      await flow.write(bytes)
    } catch {
      throw failure()
    }
  }
  const finish = async () => {
    try {
      await flow.fin()
    } catch {
      throw failure()
    }
  }
  const discard = async () => {
    try {
      for (;;) {
        const bytes = await flow.read()
        if (!bytes) return
        flow.consume(bytes.length, true)
      }
    } catch {}
  }
  const readable = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        readController = controller
      },
      async pull(controller) {
        try {
          const bytes = await flow.read()
          if (readEnded || discarding) return
          if (!bytes) {
            readEnded = true
            controller.close()
            return
          }
          controller.enqueue(bytes)
          flow.consume(bytes.length)
        } catch {
          if (readEnded) return
          readEnded = true
          controller.error(failure())
        }
      },
      cancel() {
        readEnded = true
        if (!finRequested && !flow.state.localFin) return giveUp()
        discarding = true
        flow.fullClose()
        void discard()
        return flow.closed
      },
    },
    { highWaterMark: 0 },
  )
  const writable = new HalfCloseWritable(
    {
      start(controller) {
        writeController = controller
        controller.signal.addEventListener("abort", abort, { once: true })
      },
      write,
      close: finish,
      abort: giveUp,
    },
    () => {
      finRequested = true
    },
  )
  signal.addEventListener("abort", abort, { once: true })
  session?.addEventListener("abort", lose, { once: true })
  if (session?.aborted) lose()
  if (signal.aborted) abort()
  void flow.done.catch(() => writeController.error(failure()))
  // The signal can still give up what the program has not read, long after the carrier is gone.
  void flow.released.then(endReader, endReader).finally(() => {
    signal.removeEventListener("abort", abort)
    session?.removeEventListener("abort", lose)
  })
  const stream: TcpStream = {
    readable,
    writable,
    remote,
    get counters() {
      return flow.counters
    },
  }
  return { stream, closed: flow.closed, released: flow.released }
}

class HalfCloseWriter extends WritableStreamDefaultWriter<Uint8Array> {
  constructor(
    stream: WritableStream<Uint8Array>,
    private requested: () => void,
  ) {
    super(stream)
  }
  override close(): Promise<void> {
    this.requested()
    return super.close()
  }
}
/** A queued writer.close() must remain visible while its earlier DATA waits for credit. */
class HalfCloseWritable extends WritableStream<Uint8Array> {
  constructor(
    sink: UnderlyingSink<Uint8Array>,
    private requested: () => void,
  ) {
    super(sink, { highWaterMark: 1 })
  }
  override getWriter(): WritableStreamDefaultWriter<Uint8Array> {
    return new HalfCloseWriter(this, this.requested)
  }
}
