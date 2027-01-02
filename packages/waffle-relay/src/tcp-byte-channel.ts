import { OpenHeaderDecoder, TcpFailure, type ResetCode } from "./tcp-protocol.js"

export interface ByteStream {
  readonly readable: ReadableStream<Uint8Array>
  readonly writable: WritableStream<Uint8Array>
}

export class ByteChannel {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>
  private rest: Uint8Array | undefined
  private cancellation: Promise<void> | undefined
  private lastOperation: Promise<void> | undefined
  private endHandoff: Promise<void> | undefined
  constructor(
    stream: ByteStream,
    private resetReason: (code: ResetCode) => unknown,
    private readonly receiveWindow = 262144,
  ) {
    this.reader = stream.readable.getReader()
    this.writer = stream.writable.getWriter()
    void this.reader.closed.catch(() => {})
    void this.writer.closed.catch(() => {})
  }
  async read(): Promise<Uint8Array | undefined> {
    if (this.rest?.length) {
      const bytes = this.rest
      this.rest = undefined
      return bytes
    }
    const next = await this.reader.read()
    if (next.done) return
    if (
      !(next.value instanceof Uint8Array) ||
      next.value.buffer.byteLength > 8192 + 2 + 6 * this.receiveWindow + 32
    )
      throw new TcpFailure("protocol")
    return next.value
  }
  get bufferedBytes(): number {
    return this.rest?.length ?? 0
  }

  async header(maximum: number): Promise<string> {
    const decoder = new OpenHeaderDecoder(maximum)
    for (;;) {
      const bytes = await this.read()
      if (!bytes) throw new TcpFailure("protocol")
      const result = decoder.push(bytes)
      if (!result) continue
      this.rest = result.rest
      return result.header
    }
  }
  /** True once the writable side errored; nothing written now reaches the peer. */
  get writeFailed(): boolean {
    return this.writer.desiredSize === null
  }
  write(bytes: Uint8Array): Promise<void> {
    return this.track(this.writer.write(bytes))
  }
  close(): Promise<void> {
    return this.track(this.writer.close())
  }
  /**
   * Settles once the abort or close that `reset` or `leave` started has reached the sink, or the
   * stream no longer needs it. A stream defers its sink's abort or close while a write or close is
   * in flight and calls it in the same step that settles the last one, or at once when none is.
   * Writes settle in order, so the last one issued settling means the sink has it. It never depends
   * on the abort or close itself settling.
   */
  get endHandedOff(): Promise<void> | undefined {
    return this.endHandoff
  }
  /** Gives up both directions. The peer may never see what was written last. */
  reset(code: ResetCode): Promise<void> {
    return this.end(code, () => this.writer.abort(this.resetReason(code)))
  }
  /** Gives up the peer's direction and ends our own behind everything written. */
  leave(code: ResetCode): Promise<void> {
    return this.end(code, () => this.writer.close())
  }
  private end(code: ResetCode, endWriter: () => Promise<void>): Promise<void> {
    if (this.cancellation) return this.cancellation
    this.rest = undefined
    const cancelling = this.reader.cancel(this.resetReason(code))
    const ending = endWriter()
    this.endHandoff = (this.lastOperation ?? ending).then(ignore, ignore)
    this.cancellation = Promise.allSettled([cancelling, ending]).then(async () => {
      await Promise.allSettled([this.reader.closed, this.writer.closed])
    })
    return this.cancellation
  }
  private track(operation: Promise<void>): Promise<void> {
    this.lastOperation = operation
    return operation
  }
}

function ignore(): void {}

export function browserResetReason(code: ResetCode): unknown {
  if (typeof WebTransportError === "function")
    return Reflect.construct(WebTransportError, [{ message: "TCP reset", streamErrorCode: code }])
  return { streamErrorCode: code }
}
