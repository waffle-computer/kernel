import { afterEach, expect, jest, mock, test } from "bun:test"
import { createRelayConnect } from "../src/tcp-client.js"
import { frameCredit, parseFrame } from "../src/tcp-protocol.js"
import {
  LONG_TOKEN,
  PlayedWebSocket,
  refusal,
  terminations,
  type AdapterFaults,
} from "./played-websocket.js"

const target = { host: "db.example", port: 80 }
const RESET_CLOSE = 4001
const PROTOCOL_CLOSE = 4003
const CONNECT_MS = 20
/** How long the client waits for a socket's end before it terminates the socket. */
const CLOSE_WAIT_MS = 5000
const ACCEPTED = JSON.stringify({
  v: 1,
  ok: true,
  remote: { address: "8.8.8.8", port: 80, family: "IPv4" },
  window: 16384,
})
const FIN = Uint8Array.of(1)
/** A frame of no known type. */
const BROKEN = Uint8Array.of(9)

afterEach(() => {
  jest.useRealTimers()
})

function fixture(reply: string | null = ACCEPTED, faults?: AdapterFaults, token = "fixture") {
  const socket = new PlayedWebSocket(reply, faults)
  const relay = createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => token,
    windowBytes: 16384,
    webSocket: () => socket,
    connectTimeoutMs: CONNECT_MS,
  })
  return { relay, socket }
}
test("client admits no payload until the one successful open, then waits for credit", async () => {
  const run = fixture()
  try {
    const stream = await run.relay.connect(target, new AbortController().signal)
    expect(run.socket.frames.length).toBe(1)
    const writer = stream.writable.getWriter()
    let completed = false
    const write = writer.write(new Uint8Array(32768)).then(() => {
      completed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 1))
    expect(completed).toBe(false)
    expect(stream.counters.sendOutstandingBytes).toBe(16384)
    run.socket.receive(frameCredit(16384))
    await write
    expect(
      run.socket.frames
        .filter((frame) => frame instanceof Uint8Array)
        .map((frame) => parseFrame(frame as Uint8Array).kind),
    ).toEqual(["data", "data"])
    await run.relay.close()
    expect(run.socket.closes).toEqual([RESET_CLOSE])
    expect(run.socket.detached).toBe(1)
  } finally {
    await run.relay.close()
  }
})
test("receive queue withholds credit until an actual read and rejects data after FIN", async () => {
  const run = fixture()
  try {
    const stream = await run.relay.connect(target, new AbortController().signal)
    run.socket.receive(new Uint8Array(16385))
    expect(stream.counters.receiveQueuedBytes).toBe(16384)
    expect(run.socket.frames.length).toBe(1)
    const reader = stream.readable.getReader()
    expect((await reader.read()).value?.length).toBe(16384)
    expect(stream.counters.receiveQueuedBytes).toBe(0)
    expect(run.socket.frames.length).toBe(2)
    run.socket.receive(new Uint8Array([1]))
    run.socket.receive(new Uint8Array([0, 1]))
    expect(run.socket.uncaught).toEqual([])
    await run.relay.close()
    expect(run.socket.closes).toEqual([PROTOCOL_CLOSE])
    expect(run.socket.detached).toBe(1)
  } finally {
    await run.relay.close()
  }
})
test("pre-reply carrier loss is final in N2 and no established connection reconnects", async () => {
  const run = fixture(null)
  const opening = run.relay.connect(target, new AbortController().signal)
  await new Promise((resolve) => setTimeout(resolve, 1))
  run.socket.drop(1006)
  await expect(opening).rejects.toHaveProperty("code", "ENETUNREACH")
  await run.relay.close()
  expect(run.socket.detached).toBe(1)
  expect(run.socket.frames.length).toBe(1)
})
test("an answer that is not the relay's ends the attempt and its socket", async () => {
  const run = fixture("<!doctype html>")
  const opening = run.relay.connect(target, new AbortController().signal)
  await expect(opening).rejects.toHaveProperty("code", "ENETUNREACH")
  await run.relay.close()
  expect(run.socket.uncaught).toEqual([])
  expect(run.socket.closes).toEqual([PROTOCOL_CLOSE])
  expect(run.socket.detached).toBe(1)
})
test("a broken frame ends the stream and its socket", async () => {
  const run = fixture()
  const stream = await run.relay.connect(target, new AbortController().signal)
  const read = stream.readable.getReader().read()
  run.socket.receive(BROKEN)
  expect(run.socket.uncaught).toEqual([])
  await expect(read).rejects.toHaveProperty("code", "ECONNRESET")
  await run.relay.close()
  expect(run.socket.closes).toEqual([PROTOCOL_CLOSE])
  expect(run.socket.detached).toBe(1)
})
test("a socket that refuses every close holds nothing up", async () => {
  const silent = fixture(null, { refusal })
  const waiting = silent.relay.connect(target, new AbortController().signal)
  await expect(waiting).rejects.toHaveProperty("code", "ETIMEDOUT")
  await silent.relay.close()

  const stranger = fixture("<!doctype html>", { refusal })
  const opening = stranger.relay.connect(target, new AbortController().signal)
  await expect(opening).rejects.toHaveProperty("code", "ENETUNREACH")
  await stranger.relay.close()

  const broken = fixture(ACCEPTED, { refusal })
  const stream = await broken.relay.connect(target, new AbortController().signal)
  const read = stream.readable.getReader().read()
  broken.socket.receive(BROKEN)
  await expect(read).rejects.toHaveProperty("code", "ECONNRESET")
  await broken.relay.close()
  for (const { socket } of [silent, stranger, broken])
    expect({ uncaught: socket.uncaught, detached: socket.detached }).toEqual({
      uncaught: [],
      detached: 1,
    })
})
test("a connection ends cleanly on a socket that refuses its last close", async () => {
  const unhandled: unknown[] = []
  const track = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", track)
  try {
    const run = fixture(ACCEPTED, { refusal })
    const stream = await run.relay.connect(target, new AbortController().signal)
    const end = stream.readable.getReader().read()
    await stream.writable.getWriter().close()
    run.socket.receive(FIN)
    expect((await end).done).toBe(true)
    // The runtime has reported unhandled rejections by the next turn.
    await new Promise((resolve) => setImmediate(resolve))
    expect({ unhandled, uncaught: run.socket.uncaught }).toEqual({ unhandled: [], uncaught: [] })
    expect(run.socket.detached).toBe(1)
    await run.relay.close()
  } finally {
    process.off("unhandledRejection", track)
  }
})
for (const way of ["readable.cancel", "writable.abort"] as const)
  test(`${way}() succeeds on a socket that refuses to close`, async () => {
    const run = fixture(ACCEPTED, { refusal })
    const stream = await run.relay.connect(target, new AbortController().signal)
    const givingUp = way === "readable.cancel" ? stream.readable.cancel() : stream.writable.abort()
    expect(await givingUp.catch((error: Error) => error.message)).toBeUndefined()
    expect(run.socket.detached).toBe(1)
    await run.relay.close()
  })
for (const [what, terminate] of Object.entries(terminations))
  test(`a socket that refuses to close and has ${what} is let go of once, at once`, async () => {
    const terminated = mock(terminate)
    const run = fixture(ACCEPTED, { refusal, terminate: terminate && terminated })
    const stream = await run.relay.connect(target, new AbortController().signal)
    jest.useFakeTimers()
    const read = stream.readable.getReader().read()
    run.socket.receive(BROKEN)
    expect(run.socket.detached).toBe(1)
    expect(await read.catch((error: { code: string }) => error.code)).toBe("ECONNRESET")
    await stream.writable.abort().catch(() => {})
    await run.relay.close()
    await run.relay.close()
    expect(run.socket.uncaught).toEqual([])
    expect(run.socket.detached).toBe(1)
    expect(terminated).toHaveBeenCalledTimes(terminate ? 1 : 0)
    expect(jest.getTimerCount()).toBe(0)
  })
test("an open socket that refuses to close is let go of, also before listen has returned", async () => {
  const run = fixture(null, { refusal, isOpen: true }, LONG_TOKEN)
  const opening = run.relay.connect(target, new AbortController().signal)
  await expect(opening).rejects.toHaveProperty("code", "EACCES")
  await run.relay.close()
  expect(run.socket.detached).toBe(1)
})
test("a terminate that throws in the end holds nothing up", async () => {
  const terminate = mock(terminations["a terminate that throws"])
  const run = fixture(null, { isSilent: true, terminate })
  jest.useFakeTimers()
  const opening = run.relay.connect(target, new AbortController().signal)
  const failure = opening.catch((error: { code: string }) => error.code)
  await run.socket.asked
  jest.advanceTimersByTime(CONNECT_MS)
  expect(await failure).toBe("ETIMEDOUT")
  expect(terminate).not.toHaveBeenCalled()
  jest.advanceTimersByTime(CLOSE_WAIT_MS)
  await run.relay.close()
  expect(terminate).toHaveBeenCalledTimes(1)
  expect(run.socket.detached).toBe(1)
})
test("opening timeout cleans up the carrier before close resolves", async () => {
  const run = fixture(null)
  await expect(run.relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
    "code",
    "ETIMEDOUT",
  )
  await run.relay.close()
  expect(run.socket.detached).toBe(1)
  expect(run.socket.closes).toEqual([RESET_CLOSE])
})
test("failed open reply is final and simultaneous FIN/reset settles once", async () => {
  const denied = fixture('{"v":1,"ok":false,"code":"relay-auth"}')
  await expect(denied.relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
    "code",
    "EACCES",
  )
  await denied.relay.close()
  expect(denied.socket.closes).toEqual([RESET_CLOSE])
  const run = fixture()
  const stream = await run.relay.connect(target, new AbortController().signal)
  const writer = stream.writable.getWriter()
  await writer.close()
  run.socket.receive(new Uint8Array([1]))
  expect(run.socket.uncaught).toEqual([])
  run.relay.revoke()
  await run.relay.close()
  expect(run.socket.detached).toBe(1)
  expect(run.socket.closes).toEqual([RESET_CLOSE])
})
test("no carrier, remote cleartext and invalid endpoint fail without allocating a socket", async () => {
  const onlyWT = createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => "fixture",
    carriers: ["webtransport"],
  })
  await expect(onlyWT.connect(target, new AbortController().signal)).rejects.toHaveProperty(
    "code",
    "ENETUNREACH",
  )
  await onlyWT.close()
  for (const endpoint of [
    "http://remote.example/",
    "https://user@relay.example/",
    "https://relay.example/?token=x",
    "https://relay.example/else",
  ])
    expect(() => createRelayConnect({ endpoint, getToken: () => "fixture" })).toThrow()
})

test("ambiguous destinations fail as redacted policy errors before token retrieval", async () => {
  let calls = 0
  const relay = createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => {
      calls++
      return "fixture"
    },
  })
  await expect(
    relay.connect({ host: "127.1", port: 80 }, new AbortController().signal),
  ).rejects.toHaveProperty("code", "EACCES")
  expect(calls).toBe(0)
  await relay.close()
})

test("a numeric target sends its canonical candidate names in the open header", async () => {
  const run = fixture()
  const names = ["WWW.Example.", "cdn.example"]
  const stream = await run.relay.connect(
    { host: "::ffff:93.184.216.34", port: 80, names },
    new AbortController().signal,
  )
  expect(JSON.parse(run.socket.frames[0] as string)).toMatchObject({
    host: "93.184.216.34",
    port: 80,
    names: ["www.example", "cdn.example"],
  })
  await stream.writable.abort()
  const bare = fixture()
  await bare.relay.connect(
    { host: "93.184.216.34", port: 80, names: [] },
    new AbortController().signal,
  )
  expect(JSON.parse(bare.socket.frames[0] as string)).not.toHaveProperty("names")
  await Promise.all([run.relay.close(), bare.relay.close()])
})

test("names the relay would refuse fail before token retrieval", async () => {
  let calls = 0
  const relay = createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => {
      calls++
      return "fixture"
    },
  })
  for (const target of [
    { host: "db.example", port: 80, names: ["db.example"] },
    { host: "8.8.8.8", port: 80, names: ["a.example", "b.example", "c.example"] },
    { host: "8.8.8.8", port: 80, names: ["8.8.4.4"] },
    { host: "8.8.8.8", port: 80, names: ["bad..example"] },
    { host: "8.8.8.8", port: 80, names: [1 as unknown as string] },
  ])
    await expect(relay.connect(target, new AbortController().signal)).rejects.toHaveProperty(
      "code",
      "EACCES",
    )
  expect(calls).toBe(0)
  await relay.close()
})
