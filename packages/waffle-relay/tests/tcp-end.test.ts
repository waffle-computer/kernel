// How a connection ends for the program: what arrived before the end is read first. Every test runs
// over a fake relay on both carriers, which ends a connection in the order the real one does.
import { expect, test } from "bun:test"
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

const WINDOW = 16384
const target = { host: "echo.example", port: 80 }
const remote = { address: "8.8.8.8", port: 80, family: "IPv4" } as const
const reply = { v: 1, ok: true, remote, window: WINDOW } as const
/** How the relay ends a carrier, as WebSocket close codes and WebTransport stream endings. */
enum Ending {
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
interface Wire {
  readonly relay: ReturnType<typeof createRelayConnect>
  send(frame: TcpFrame): void
  end(how: Ending): void
}

function encodeMessage(frame: TcpFrame): Uint8Array {
  if (frame.kind === "data") return frameData(frame.bytes)
  return frame.kind === "credit" ? frameCredit(frame.bytes) : Uint8Array.of(1)
}

function websocket(): Wire {
  let events: WebSocketEvents | undefined
  const socket: ClientWebSocket = {
    bufferedAmount: 0,
    send(data) {
      if (typeof data === "string") queueMicrotask(() => events?.message(JSON.stringify(reply)))
    },
    close: (code) => queueMicrotask(() => events?.close(code)),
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
      windowBytes: WINDOW,
      webSocket: () => socket,
    }),
    send: (frame) => events!.message(encodeMessage(frame)),
    // The client may have closed first, and its close and the relay's cross.
    end: (how) => events?.close(closeCode[how]),
  }
}

function webtransport(): Wire & { sendBytes(bytes: Uint8Array<ArrayBuffer>): void } {
  let output: ReadableByteStreamController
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
      if (!opened && header.push(bytes)) {
        opened = true
        output.enqueue(encodeOpenHeader(reply) as Uint8Array<ArrayBuffer>)
      }
    },
  })
  const closed = Promise.withResolvers<void>()
  const discovery = { v: 1, webtransport: { url: "https://127.0.0.1:4433/v1/tcp/wt" } }
  return {
    relay: createRelayConnect({
      endpoint: "https://relay.example/",
      getToken: () => "fixture",
      carriers: ["webtransport"],
      windowBytes: WINDOW,
      webTransport: () => ({
        ready: Promise.resolve(),
        closed: closed.promise,
        createBidirectionalStream: async () => ({ readable, writable }),
        close: () => closed.resolve(),
      }),
      fetch: Object.assign(async () => Response.json(discovery), { preconnect: () => {} }),
    }),
    send: (frame) => output.enqueue(encodeStreamFrame(frame)),
    sendBytes: (bytes) => output.enqueue(bytes),
    end(how) {
      if (how === Ending.DrainExpired) output.error(new Error("RESET_STREAM 3"))
      else output.close()
    },
  }
}

const answer = Uint8Array.from({ length: 10_000 }, (_, index) => index % 251)
/** The answer as the relay forwards it: one frame for each read from the target. */
function sendAnswer(wire: Wire): void {
  wire.send({ kind: "data", bytes: answer.slice(0, 7000) })
  wire.send({ kind: "data", bytes: answer.slice(7000) })
}

const received = (stream: TcpStream, bytes: number) =>
  until(() => stream.counters.payloadReceived === bytes)
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setTimeout(resolve, 1))
}

/** Waits until the client knows that the relay ended the connection. */
const over = (writer: WritableStreamDefaultWriter<Uint8Array>) =>
  writer.closed.then(
    () => "closed",
    (error: { code?: string }) => error.code,
  )

/** Everything `reader` still gets, and how it ends. */
async function rest(reader: ReadableStreamDefaultReader<Uint8Array>) {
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

async function connected(wire: Wire, signal = new AbortController().signal) {
  const stream = await wire.relay.connect(target, signal)
  return { stream, writer: stream.writable.getWriter(), reader: stream.readable.getReader() }
}

for (const [carrier, open] of Object.entries({ webtransport, websocket })) {
  test(`${carrier}: an answer the program has not read comes before the target's reset`, async () => {
    const wire = open()
    const { writer, reader } = await connected(wire)
    sendAnswer(wire)
    wire.end(Ending.TargetReset)
    expect(await over(writer)).toBe("ECONNRESET")
    expect(await rest(reader)).toEqual({ bytes: answer, end: "ECONNRESET" })
    await wire.relay.close()
  })

  test(`${carrier}: a target that ended its half and then reset gives the answer and its end of file`, async () => {
    const wire = open()
    const { writer, reader } = await connected(wire)
    sendAnswer(wire)
    wire.send({ kind: "fin" })
    wire.end(Ending.TargetReset)
    expect(await over(writer)).toBe("ECONNRESET")
    expect(await rest(reader)).toEqual({ bytes: answer, end: "eof" })
    await wire.relay.close()
  })

  test(`${carrier}: a half-closed program reads the answer and its end after the drain expired`, async () => {
    const wire = open()
    const { stream, writer, reader } = await connected(wire)
    await writer.close()
    sendAnswer(wire)
    wire.send({ kind: "fin" })
    await received(stream, answer.length)
    wire.end(Ending.DrainExpired)
    await new Promise((resolve) => setTimeout(resolve, 1))
    expect(await rest(reader)).toEqual({ bytes: answer, end: "eof" })
    await wire.relay.close()
  })

  test(`${carrier}: a program that asks for the end after a graceful close gets end of file`, async () => {
    const wire = open()
    const { stream, writer, reader } = await connected(wire)
    await writer.close()
    wire.send({ kind: "data", bytes: answer })
    expect((await reader.read()).value).toEqual(answer)
    wire.send({ kind: "fin" })
    await until(() => stream.counters.creditHandedToCarrier === answer.length)
    wire.end(Ending.Graceful)
    await reader.closed
    expect(await rest(reader)).toEqual({ bytes: new Uint8Array(), end: "eof" })
    await wire.relay.close()
  })

  test(`${carrier}: a chunk that waits in the stream survives the target's reset`, async () => {
    const wire = open()
    const { stream, writer, reader } = await connected(wire)
    void reader.read().catch(() => {})
    reader.releaseLock()
    wire.send({ kind: "data", bytes: answer })
    await until(() => stream.counters.consumerReleased === answer.length)
    wire.end(Ending.TargetReset)
    expect(await over(writer)).toBe("ECONNRESET")
    await new Promise((resolve) => setTimeout(resolve, 1))
    const next = stream.readable.getReader()
    expect(await rest(next)).toEqual({ bytes: answer, end: "ECONNRESET" })
    await wire.relay.close()
  })

  for (const way of ["signal", "revoke", "close", "cancel"] as const)
    test(`${carrier}: ${way} gives up an answer that outlived its connection`, async () => {
      const wire = open()
      const abort = new AbortController()
      const reason = new Error("the program is done")
      const { stream, writer, reader } = await connected(wire, abort.signal)
      sendAnswer(wire)
      wire.end(Ending.TargetReset)
      expect(await over(writer)).toBe("ECONNRESET")
      expect(stream.counters.receiveQueuedBytes).toBe(answer.length)
      expect(stream.counters.failedReceiveBytes).toBe(0)
      if (way === "signal") abort.abort(reason)
      if (way === "revoke") wire.relay.revoke()
      if (way === "close") await wire.relay.close()
      if (way === "cancel") await reader.cancel()
      expect(stream.counters.failedReceiveBytes).toBe(answer.length)
      const { bytes, end } = await rest(reader)
      expect(bytes.length).toBe(0)
      expect(end).toBe(
        { signal: reason, revoke: "ECONNRESET", close: "ECONNRESET", cancel: "eof" }[way],
      )
      await wire.relay.close()
    })
}

test("webtransport: a stream that ends inside a frame gives the bytes before the end", async () => {
  const wire = webtransport()
  const { stream, writer, reader } = await connected(wire)
  const arrived = answer.slice(0, 6000)
  wire.sendBytes(encodeStreamFrame({ kind: "data", bytes: answer }).slice(0, 5 + arrived.length))
  await received(stream, arrived.length)
  wire.end(Ending.TargetReset)
  expect(await over(writer)).toBe("ECONNRESET")
  expect(await rest(reader)).toEqual({ bytes: arrived, end: "ECONNRESET" })
  await wire.relay.close()
})
