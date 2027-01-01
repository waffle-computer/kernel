// How a connection ends for the program: what arrived before the end is read first. Every test runs
// over a fake relay on both carriers.
import { expect, jest, test } from "bun:test"
import { getEventListeners } from "node:events"
import { encodeStreamFrame } from "../src/tcp-frame-stream.js"
import { DRAIN_MS, type TcpStream } from "../src/tcp-protocol.js"
import {
  Ending,
  WINDOW,
  answer,
  received,
  sendAnswer,
  target,
  until,
  websocket,
  webtransport,
  type Wire,
} from "./played-relay.js"

const UPLOADS = 12
/** What the collector may miss. */
const MISSED = 2

/** Waits for the end of a stream's half: for a writer, until the client knows of the relay's end. */
const over = (half: { readonly closed: Promise<unknown> }) =>
  half.closed.then(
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

/** Leaves `bytes` in the stream's own queue: its reader lets go while a read waits for them. */
async function queueInStream(wire: Wire, stream: TcpStream, bytes: Uint8Array): Promise<void> {
  const reader = stream.readable.getReader()
  void reader.read().catch(() => {})
  reader.releaseLock()
  wire.send({ kind: "data", bytes })
  await until(() => stream.counters.consumerReleased === bytes.length)
}

/** An upload that knows the views which the client made of it. */
class Upload extends Uint8Array {
  readonly views: WeakRef<object>[] = []
  override subarray(begin?: number, end?: number): Uint8Array<ArrayBuffer> {
    const view = super.subarray(begin, end)
    this.views.push(new WeakRef(view))
    return view
  }
}

/** Waits until all but a few of `held` are collected. The collector may miss some. */
async function collected(held: readonly WeakRef<object>[]): Promise<boolean> {
  const left = () => held.filter((entry) => entry.deref() !== undefined).length
  for (let tries = 0; tries < 50 && left() > MISSED; tries++) {
    await Bun.sleep(1)
    Bun.gc(true)
  }
  return left() <= MISSED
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

  test(`${carrier}: the last byte of an ended connection ends the readable without another read`, async () => {
    const wire = open()
    const { writer, reader } = await connected(wire)
    wire.send({ kind: "data", bytes: answer })
    wire.end(Ending.TargetReset)
    expect(await over(writer)).toBe("ECONNRESET")
    expect((await reader.read()).value).toEqual(answer)
    expect(await over(reader)).toBe("ECONNRESET")
    await wire.relay.close()
  })

  test(`${carrier}: a chunk that waits in the stream survives the target's reset`, async () => {
    const wire = open()
    const { stream, writer, reader } = await connected(wire)
    reader.releaseLock()
    await queueInStream(wire, stream, answer.slice(0, 7000))
    wire.send({ kind: "data", bytes: answer.slice(7000) })
    wire.end(Ending.TargetReset)
    expect(await over(writer)).toBe("ECONNRESET")
    expect(await rest(stream.readable.getReader())).toEqual({ bytes: answer, end: "ECONNRESET" })
    await wire.relay.close()
  })

  for (const way of ["signal", "revoke", "close"] as const) {
    const reason = new Error("the program is done")
    const giveUp = async (wire: Wire, abort: AbortController) => {
      if (way === "signal") abort.abort(reason)
      if (way === "revoke") wire.relay.revoke()
      if (way === "close") await wire.relay.close()
    }

    test(`${carrier}: ${way} ends the reads of an open connection at once`, async () => {
      const wire = open()
      const abort = new AbortController()
      const { stream, reader } = await connected(wire, abort.signal)
      reader.releaseLock()
      await queueInStream(wire, stream, answer)
      // The credit for the chunk in the stream is back, so a whole window can follow it.
      const refill = new Uint8Array(WINDOW)
      wire.send({ kind: "data", bytes: refill })
      await received(stream, answer.length + refill.length)
      await giveUp(wire, abort)
      expect(stream.counters.failedReceiveBytes).toBe(refill.length)
      const { bytes, end } = await rest(stream.readable.getReader())
      expect(bytes.length).toBe(0)
      expect(end).toBe(way === "signal" ? reason : "ECONNRESET")
      await wire.relay.close()
    })

    test(`${carrier}: ${way} leaves the program what an ended connection received`, async () => {
      const wire = open()
      const abort = new AbortController()
      const { writer, reader } = await connected(wire, abort.signal)
      sendAnswer(wire)
      wire.end(Ending.TargetReset)
      // Acts in the very step in which the writer hears of the end.
      const ended = await writer.closed.catch(async (error: { code?: string }) => {
        await giveUp(wire, abort)
        return error.code
      })
      expect(ended).toBe("ECONNRESET")
      expect(await rest(reader)).toEqual({ bytes: answer, end: "ECONNRESET" })
      await wire.relay.close()
    })
  }

  test(`${carrier}: cancel frees an answer that outlived its connection`, async () => {
    const wire = open()
    const { stream, writer, reader } = await connected(wire)
    sendAnswer(wire)
    wire.end(Ending.TargetReset)
    expect(await over(writer)).toBe("ECONNRESET")
    expect(stream.counters.receiveQueuedBytes).toBe(answer.length)
    expect(stream.counters.failedReceiveBytes).toBe(0)
    await reader.cancel()
    expect(stream.counters.failedReceiveBytes).toBe(answer.length)
    expect(await rest(reader)).toEqual({ bytes: new Uint8Array(), end: "eof" })
    await wire.relay.close()
  })

  test(`${carrier}: nothing keeps refused uploads and answers that nobody reads`, async () => {
    const wire = open()
    const { signal } = new AbortController()
    /** The program holds the stream of a refused upload and its writer, and nothing else of it. */
    const refused = async () => {
      const upload = new Upload(4 * WINDOW)
      const { stream, writer } = await connected(wire, signal)
      const writing = writer.write(upload).catch((error: { code?: string }) => error.code)
      // The first window is on its way, and the client holds the rest until there is credit.
      await until(() => upload.views.length === 2)
      expect(stream.counters.sendOutstandingBytes).toBe(WINDOW)
      sendAnswer(wire)
      wire.end(Ending.TargetReset)
      expect(await writing).toBe("ECONNRESET")
      expect(await over(writer)).toBe("ECONNRESET")
      return { stream, writer, views: upload.views }
    }
    const held: Awaited<ReturnType<typeof refused>>[] = []
    for (let count = 0; count < UPLOADS; count++) held.push(await refused())
    // Each connection listens until its carrier is cleaned up, which the writer hears of first.
    await until(() => getEventListeners(signal, "abort").length === 0)
    expect(await collected(held.flatMap(({ views }) => views))).toBe(true)
    expect(held.every(({ stream }) => stream.counters.receiveQueuedBytes === answer.length)).toBe(
      true,
    )
    const writers = held.map(({ writer }) => writer)
    const readables = held.splice(0).map(({ stream }) => new WeakRef(stream.readable))
    expect(await collected(readables)).toBe(true)
    expect(new Set(await Promise.all(writers.map(over)))).toEqual(new Set(["ECONNRESET"]))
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

for (const [when, end] of [
  ["before", "reset"],
  ["after", "fin"],
] as const)
  test(`webtransport: a program that leaves ${when} closing its upload ends it with a ${end}`, async () => {
    const wire = webtransport()
    const program = new AbortController()
    const { writer } = await connected(wire, program.signal)
    await writer.write(answer)
    if (when === "after") await writer.close()
    program.abort(new Error("the program is gone"))
    expect(await wire.uploadEnd).toBe(end)
    await wire.relay.close()
  })

test("websocket: a relay that still reads the upload has the drain time again before the socket is torn down", async () => {
  jest.useFakeTimers()
  try {
    const calls: string[] = []
    const wire = websocket(WINDOW, calls)
    const { writer, reader } = await connected(wire)
    await writer.write(answer)
    await writer.close()
    void reader.cancel().catch(() => {})
    jest.advanceTimersByTime(DRAIN_MS)
    expect(calls).toEqual(["close 4001"])
    jest.advanceTimersByTime(DRAIN_MS - 1)
    expect(calls).toEqual(["close 4001"])
    jest.advanceTimersByTime(1)
    expect(calls).toEqual(["close 4001", "terminate"])
    await wire.relay.close()
  } finally {
    jest.useRealTimers()
  }
})

test("websocket: a relay that does not answer the graceful close has the drain time once", async () => {
  jest.useFakeTimers()
  try {
    const calls: string[] = []
    const wire = websocket(WINDOW, calls)
    const { writer, reader } = await connected(wire)
    await writer.close()
    wire.send({ kind: "fin" })
    expect(await rest(reader)).toEqual({ bytes: new Uint8Array(), end: "eof" })
    jest.advanceTimersByTime(DRAIN_MS - 1)
    expect(calls).toEqual(["close 1000"])
    jest.advanceTimersByTime(1)
    expect(calls).toEqual(["close 1000", "terminate"])
    await wire.relay.close()
  } finally {
    jest.useRealTimers()
  }
})
