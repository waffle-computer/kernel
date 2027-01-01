// The client's WebSocket as a test plays it. It keeps the rules of a page's own WebSocket, which
// Bun's and the `ws` package's don't all have: https://websockets.spec.whatwg.org/#dom-websocket-close
import type { ClientWebSocket, WebSocketEvents } from "../src/tcp-websocket.js"

const NORMAL_CLOSE = 1000
/** Besides 1000, a page may give only these codes. */
const [FIRST_OWN_CLOSE, LAST_OWN_CLOSE] = [3000, 4999]

/** What a trusted adapter may do that a page's own WebSocket does not. */
export interface AdapterFaults {
  /** Every close throws this. */
  readonly refusal?: Error
  /** A close is taken and never reported. */
  readonly isSilent?: boolean
  readonly terminate?: () => void
  /** The adapter wraps an open socket, so `listen` reports the open before it returns. */
  readonly isOpen?: boolean
}

export const refusal = new Error("The adapter cannot close")
/** Makes an open that is longer than the relay takes, so the client gives up as it sends it. */
export const LONG_TOKEN = "x".repeat(8192)
/** What an adapter that refuses to close may have beside that. */
export const terminations = {
  "no terminate": undefined,
  "a terminate": () => {},
  "a terminate that throws": () => {
    throw new Error("The adapter cannot terminate")
  },
}

export class PlayedWebSocket implements ClientWebSocket {
  bufferedAmount = 0
  /** What the client sent, its open first. */
  readonly frames: (string | Uint8Array)[] = []
  /** The codes the client closed with. */
  readonly closes: number[] = []
  /** What a browser would report as uncaught errors of the page. */
  readonly uncaught: unknown[] = []
  detached = 0
  readonly terminate: (() => void) | undefined
  readonly #asked = Promise.withResolvers<void>()
  /** Settles when the client has sent its open. */
  readonly asked = this.#asked.promise
  #events: WebSocketEvents | undefined

  /** The relay answers the open with `reply`, if there is one. */
  constructor(
    private readonly reply: string | null,
    private readonly faults: AdapterFaults = {},
  ) {
    this.terminate = faults.terminate
  }

  send(data: string | Uint8Array<ArrayBuffer>): void {
    this.frames.push(data)
    this.#asked.resolve()
    if (typeof data === "string" && this.reply !== null)
      queueMicrotask(() => this.receive(this.reply))
  }

  close(code: number): void {
    if (this.faults.refusal) throw this.faults.refusal
    if (code !== NORMAL_CLOSE && (code < FIRST_OWN_CLOSE || code > LAST_OWN_CLOSE))
      throw new DOMException(`A page may not close with ${code}`, "InvalidAccessError")
    this.closes.push(code)
    if (!this.faults.isSilent) queueMicrotask(() => this.drop(code))
  }

  listen(events: WebSocketEvents): () => void {
    this.#events = events
    if (this.faults.isOpen) events.open()
    else queueMicrotask(() => events.open())
    return () => {
      this.detached++
      this.#events = undefined
    }
  }

  /** A message from the relay. As in a browser, the relay never learns what its listener throws. */
  receive(data: unknown): void {
    try {
      this.#events?.message(data)
    } catch (error) {
      this.uncaught.push(error)
    }
  }

  /** The adapter reports an error. */
  fail(): void {
    this.#events?.error()
  }

  /** The carrier is gone, with this close code. */
  drop(code: number): void {
    this.#events?.close(code)
  }
}
