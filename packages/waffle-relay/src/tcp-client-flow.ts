import type { TcpFlow } from "./tcp-flow.js"
import { RelayConnectError, ResetCode, type TcpRemote, type TcpStream } from "./tcp-protocol.js"

export function clientFlow(
  flow: TcpFlow,
  remote: TcpRemote,
  signal: AbortSignal,
  session?: AbortSignal,
) {
  let readEnded = false
  let discarding = false
  const fin: FinRequest = { asked: false }
  let readController: ReadableStreamDefaultController<Uint8Array>
  let writeController: WritableStreamDefaultController
  let failure = () => (signal.aborted ? signal.reason : new RelayConnectError("ECONNRESET"))
  const failReader = () => {
    if (readEnded) return
    readEnded = true
    readController.error(failure())
  }
  /** Reads end at once, and what the program has not read is freed. */
  const giveUp = () => {
    failReader()
    return flow.abort(failure(), ResetCode.TargetReset)
  }
  const abort = () => {
    void giveUp().catch(() => {})
  }
  const lose = () => {
    void flow.reset(failure(), ResetCode.TargetReset).catch(() => {})
  }
  /**
   * Ends the readable once the program has everything that arrived. The stream keeps a chunk of its
   * own when a reader lets go during a read. An error would drop that chunk, so the read behind it
   * ends the readable instead.
   */
  const endReader = () => {
    if (readEnded || !flow.exhausted || readController.desiredSize !== 0) return
    if (!flow.state.remoteFin) return failReader()
    readEnded = true
    readController.close()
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
          endReader()
        } catch {
          failReader()
        }
      },
      cancel() {
        readEnded = true
        if (!fin.asked && !flow.state.localFin) return giveUp()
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
    fin,
  )
  signal.addEventListener("abort", abort, { once: true })
  session?.addEventListener("abort", lose, { once: true })
  if (session?.aborted) lose()
  if (signal.aborted) abort()
  /**
   * The connection is over. What it received belongs to the readable alone, as a socket's receive
   * buffer does, so nothing else may keep it or take it back. The program can act on the end as
   * soon as the writer has it, so the writer comes last.
   */
  const settle = () => {
    signal.removeEventListener("abort", abort)
    session?.removeEventListener("abort", lose)
    writeController.signal.removeEventListener("abort", abort)
    const reason = failure()
    failure = () => reason
    endReader()
    return reason
  }
  void flow.done.then(settle, () => writeController.error(settle()))
  const stream: TcpStream = {
    readable,
    writable,
    remote,
    get counters() {
      return flow.counters
    },
  }
  return { stream, closed: flow.closed }
}

/** Whether the program has asked for its FIN. The writers share it, and hold nothing else. */
interface FinRequest {
  asked: boolean
}
class HalfCloseWriter extends WritableStreamDefaultWriter<Uint8Array> {
  constructor(
    stream: WritableStream<Uint8Array>,
    private fin: FinRequest,
  ) {
    super(stream)
  }
  override close(): Promise<void> {
    this.fin.asked = true
    return super.close()
  }
}
/** A queued writer.close() must remain visible while its earlier DATA waits for credit. */
class HalfCloseWritable extends WritableStream<Uint8Array> {
  constructor(
    sink: UnderlyingSink<Uint8Array>,
    private fin: FinRequest,
  ) {
    super(sink, { highWaterMark: 1 })
  }
  override getWriter(): WritableStreamDefaultWriter<Uint8Array> {
    return new HalfCloseWriter(this, this.fin)
  }
}
