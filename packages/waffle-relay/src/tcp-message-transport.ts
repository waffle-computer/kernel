import {
  MAX_OPEN_BYTES,
  PROTOCOL_CLOSE,
  TcpFailure,
  frameCredit,
  frameData,
  parseFrame,
  type TcpFrame,
} from "./tcp-protocol.js"
import type { FrameTransport, TcpFlow, CleanupBudget } from "./tcp-flow.js"
import type { ClientWebSocket } from "./tcp-websocket.js"
import type { ResetCode } from "./tcp-byte-channel.js"

function encodeMessage(frame: TcpFrame): Uint8Array<ArrayBuffer> {
  if (frame.kind === "data") return frameData(frame.bytes)
  if (frame.kind === "credit") return frameCredit(frame.bytes)
  return Uint8Array.of(1)
}

export class MessageTransport implements FrameTransport {
  readonly kind = "websocket"
  readonly closed = Promise.withResolvers<void>()
  private flow: TcpFlow | undefined
  private first = true
  private fault: (error: unknown) => void = () => {}
  private detach = () => {}
  private ended = false
  private closeRequested = false
  private timer: ReturnType<typeof setTimeout> | undefined
  constructor(
    private ws: ClientWebSocket,
    private onHeader: (text: string) => void,
  ) {}
  start(open: () => void = () => {}): void {
    this.detach = this.ws.listen({
      open,
      message: (data) => this.message(data),
      error: () => this.fault(new Error("carrier loss")),
      close: (code) => this.end(code),
    })
    // An adapter may report events before `listen` returns, so the end may have come already.
    if (this.ended) this.detach()
  }
  setFault(callback: (error: unknown) => void): void {
    this.fault = callback
  }
  attach(flow: TcpFlow): void {
    this.flow = flow
  }
  async write(frame: TcpFrame, handoff: () => void): Promise<void> {
    const bytes = encodeMessage(frame)
    handoff()
    await this.ws.send(bytes)
  }
  finish(): Promise<void> {
    if (!this.ended) this.closeOnce(1000)
    return this.closed.promise
  }
  reset(code: ResetCode, budget?: CleanupBudget): Promise<void> {
    this.closeOnce(4000 + code)
    if (this.ended) return this.closed.promise
    let remaining = 5000
    try {
      remaining = budget?.remaining() ?? 5000
    } catch {
      remaining = 0
    }
    if (this.ws.terminate) this.timer ??= setTimeout(() => this.forceEnd(), remaining)
    return this.closed.promise
  }
  /** A socket that refuses to close may never report an end, so the refusal is its end. */
  private closeOnce(code: number): void {
    if (this.closeRequested || this.ended) return
    this.closeRequested = true
    try {
      this.ws.close(code)
    } catch {
      this.letGo()
      this.forceEnd()
    }
  }
  /** Ends the socket at once where the adapter can. If that fails too, nothing else ends it. */
  private forceEnd(): void {
    try {
      this.ws.terminate?.()
    } catch {
      this.letGo()
    }
  }
  /** Nothing more is heard from the socket or waited for. */
  private letGo(): void {
    if (this.ended) return
    this.ended = true
    clearTimeout(this.timer)
    this.detach()
    this.closed.resolve()
  }
  private message(value: unknown): void {
    try {
      if (this.first) {
        if (typeof value !== "string" || new TextEncoder().encode(value).length > MAX_OPEN_BYTES)
          throw new TcpFailure("protocol")
        this.first = false
        this.onHeader(value)
        return
      }
      if (!this.flow) throw new TcpFailure("protocol")
      if (!(value instanceof Uint8Array) && !(value instanceof ArrayBuffer))
        throw new TcpFailure("protocol")
      this.flow.receive(parseFrame(value instanceof Uint8Array ? value : new Uint8Array(value)))
    } catch (error) {
      this.closeOnce(PROTOCOL_CLOSE)
      this.fault(error)
    }
  }
  private end(code: number): void {
    if (this.ended) return
    this.letGo()
    if (code !== 1000 || !this.flow) {
      const error = new Error("TCP carrier ended")
      this.fault(error)
    } else {
      try {
        this.flow.eof()
      } catch (error) {
        this.fault(error)
      }
    }
  }
}
