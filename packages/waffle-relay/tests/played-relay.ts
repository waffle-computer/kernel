// A fake relay on both carriers. It ends a connection in the order the real one does.
import { createRelayConnect } from "../src/tcp-client.js"
import { encodeStreamFrame } from "../src/tcp-frame-stream.js"
import {
  OpenHeaderDecoder,
  encodeOpenHeader,
  frameCredit,
  frameData,
  type TcpFrame,
  type TcpStream,
} from "../src/tcp-protocol.js"
import type { ClientWebSocket, WebSocketEvents } from "../src/tcp-websocket.js"

export const WINDOW = 16384
export const target = { host: "echo.example", port: 80 }
const remote = { address: "8.8.8.8", port: 80, family: "IPv4" } as const
const replyOf = (window: number) => ({ v: 1, ok: true, remote, window }) as const
/** How the relay ends a carrier, as WebSocket close codes and WebTransport stream endings. */
export enum Ending {
  Graceful,
  TargetReset,
  DrainExpired,
}
const closeCode = {
  [Ending.Graceful]: 1000,
  [Ending.TargetReset]: 4001,
  [Ending.DrainExpired]: 4003,
}

/** The relay's side of one open connection. */
export interface Wire {
  readonly relay: ReturnType<typeof createRelayConnect>
  send(frame: TcpFrame): void
  end(how: Ending): void
}

function encodeMessage(frame: TcpFrame): Uint8Array {
  if (frame.kind === "data") return frameData(frame.bytes)
  return frame.kind === "credit" ? frameCredit(frame.bytes) : Uint8Array.of(1)
}

/** With `calls`, the socket answers no close, and lists how the client ends it. */
export function websocket(window = WINDOW, calls?: string[]): Wire {
  let events: WebSocketEvents | undefined
  const socket: ClientWebSocket = {
    bufferedAmount: 0,
    send(data) {
      if (typeof data === "string")
        queueMicrotask(() => events?.message(JSON.stringify(replyOf(window))))
    },
    close(code) {
      if (calls) calls.push(`close ${code}`)
      else queueMicrotask(() => events?.close(code))
    },
    ...(calls && {
      terminate() {
        calls.push("terminate")
        events?.close(1006)
      },
    }),
    listen(value) {
      events = value
      queueMicrotask(() => value.open())
      return () => {
        events = undefined
      }
    },
  }
  return {
    relay: createRelayConnect({
      endpoint: "https://relay.example/",
      getToken: () => "fixture",
      carriers: ["websocket"],
      windowBytes: window,
      webSocket: () => socket,
    }),
    send: (frame) => events!.message(encodeMessage(frame)),
    // The client may have closed first, and its close and the relay's cross.
    end: (how) => events?.close(closeCode[how]),
  }
}

interface StreamWire extends Wire {
  sendBytes(bytes: Uint8Array<ArrayBuffer>): void
  /** How the client ended its own direction: a transport FIN or a RESET_STREAM. */
  readonly uploadEnd: Promise<"fin" | "reset">
}

/** With `isStuck`, no stream's abort ever settles, so the client can't clean up. */
export function webtransport(window = WINDOW, isStuck = false): StreamWire {
  let output: ReadableByteStreamController
  const uploadEnd = Promise.withResolvers<"fin" | "reset">()
  /** The relay's answer to one open header. Later connections share the session. */
  const openStream = () => {
    let opened = false
    const header = new OpenHeaderDecoder()
    const readable = new ReadableStream<Uint8Array>({
      type: "bytes",
      start(controller) {
        output = controller as ReadableByteStreamController
      },
    })
    const writable = new WritableStream<Uint8Array>({
      write(bytes) {
        if (opened || !header.push(bytes)) return
        opened = true
        output.enqueue(encodeOpenHeader(replyOf(window)) as Uint8Array<ArrayBuffer>)
      },
      close: () => uploadEnd.resolve("fin"),
      abort() {
        uploadEnd.resolve("reset")
        return isStuck ? new Promise<void>(() => {}) : undefined
      },
    })
    return { readable, writable }
  }
  const closed = Promise.withResolvers<void>()
  const discovery = { v: 1, webtransport: { url: "https://127.0.0.1:4433/v1/tcp/wt" } }
  return {
    relay: createRelayConnect({
      endpoint: "https://relay.example/",
      getToken: () => "fixture",
      carriers: ["webtransport"],
      windowBytes: window,
      webTransport: () => ({
        ready: Promise.resolve(),
        closed: closed.promise,
        createBidirectionalStream: async () => openStream(),
        close: () => closed.resolve(),
      }),
      fetch: Object.assign(async () => Response.json(discovery), { preconnect: () => {} }),
    }),
    send: (frame) => output.enqueue(encodeStreamFrame(frame)),
    sendBytes: (bytes) => output.enqueue(bytes),
    uploadEnd: uploadEnd.promise,
    end(how) {
      if (how === Ending.DrainExpired) output.error(new Error("RESET_STREAM 3"))
      else output.close()
    },
  }
}

export const answer = Uint8Array.from({ length: 10_000 }, (_, index) => index % 251)
/** The answer as the relay forwards it: one frame for each read from the target. */
export function sendAnswer(wire: Wire): void {
  wire.send({ kind: "data", bytes: answer.slice(0, 7000) })
  wire.send({ kind: "data", bytes: answer.slice(7000) })
}

export const received = (stream: TcpStream, bytes: number) =>
  until(() => stream.counters.payloadReceived === bytes)
export async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** Waits for the end of a stream's half: for a writer, until the client knows of the relay's end. */
export const over = (half: { readonly closed: Promise<unknown> }) =>
  half.closed.then(
    () => "closed",
    (error: { code?: string }) => error.code,
  )

/** Everything `reader` still gets, and how it ends. */
export async function rest(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const bytes: number[] = []
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) return { bytes: Uint8Array.from(bytes), end: "eof" }
      bytes.push(...next.value)
    }
  } catch (error) {
    return { bytes: Uint8Array.from(bytes), end: (error as { code?: string }).code ?? error }
  }
}
