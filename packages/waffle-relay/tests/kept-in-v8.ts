// A program for `node --expose-gc`. It ends twelve connections whose answer nobody reads, keeps only
// what its argument names, and prints how many of their receive buffers are still in memory.
import type { TcpStream } from "../src/tcp-protocol.js"
import {
  Ending,
  answer,
  received,
  sendAnswer,
  target,
  until,
  websocket,
  webtransport,
  type Wire,
} from "./played-relay.js"

const CONNECTIONS = 12
/** A receive buffer of this size stands out from all else that Node allocates here. */
const WINDOW = 262144
/** Node frees some of the memory only after a later collection. */
const LOOKS = 50

const { signal } = new AbortController()
const code = (error: { code?: string }) => error.code

async function answerAndReset(wire: Wire, stream: TcpStream): Promise<void> {
  sendAnswer(wire)
  await received(stream, answer.length)
  wire.end(Ending.TargetReset)
}

/** An upload that the target refuses. It lets go of both halves and returns nothing. */
async function upload(wire: Wire): Promise<void> {
  const stream = await wire.relay.connect(target, signal)
  const [reader, writer] = [stream.readable.getReader(), stream.writable.getWriter()]
  const writing = writer.write(new Uint8Array(4 * WINDOW))
  try {
    await until(() => stream.counters.sendOutstandingBytes === WINDOW)
    await answerAndReset(wire, stream)
    await writing
  } finally {
    writer.releaseLock()
    reader.releaseLock()
  }
}

/** Keeps how each upload failed, as a caller does for a report. */
async function results(wire: Wire) {
  const kept: PromiseSettledResult<void>[] = []
  for (let count = 0; count < CONNECTIONS; count++)
    kept.push(...(await Promise.allSettled([upload(wire)])))
  return () => kept.map((result) => (result.status === "rejected" ? code(result.reason) : "sent"))
}

/** Keeps the connector after it could not clean up a single connection. */
async function connector() {
  const wire = webtransport(WINDOW, true)
  const endings: Promise<unknown>[] = []
  for (let count = 0; count < CONNECTIONS; count++) {
    const stream = await wire.relay.connect(target, signal)
    await answerAndReset(wire, stream)
    endings.push(stream.writable.getWriter().closed.catch(code))
  }
  const ended = await Promise.all(endings)
  const { relay } = wire
  const closing = await relay.close().catch((error: Error) => error.message)
  return () => ended.concat(closing, relay.carrier)
}

/** What is in buffers once the collector has nothing more to free. */
async function settled(): Promise<number> {
  for (let looks = 0; looks < LOOKS; looks++) {
    globalThis.gc!()
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  return process.memoryUsage().arrayBuffers
}

const scenes: Record<string, () => Promise<() => unknown[]>> = {
  "results over websocket": () => results(websocket(WINDOW)),
  "results over webtransport": () => results(webtransport(WINDOW)),
  connector,
}
/** Node has some of its own. */
const before = await settled()
const keep = await scenes[process.argv.at(-1)!]!()
const left = Math.round(((await settled()) - before) / WINDOW)
// What was kept is used once more, so that it lives until here.
console.log(JSON.stringify({ left, kept: Array.from(new Set(keep())) }))
