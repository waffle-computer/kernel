import { afterEach, expect, jest, mock, test } from "bun:test"
import { createRelayConnect } from "../src/tcp-client.js"
import { RelayConnectError } from "../src/tcp-protocol.js"
import {
  MAX_IPV4_PAYLOAD_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_NAME_BYTES,
  MAX_PAYLOAD_BYTES,
  UdpFamily,
  encodeDatagram,
  parseInbound,
} from "../src/udp-protocol.js"
import { HIGH_WATER_BYTES, type UdpAssociation } from "../src/udp-websocket.js"
import {
  LONG_TOKEN,
  PlayedWebSocket,
  refusal,
  terminations,
  type AdapterFaults,
} from "./played-websocket.js"
import { CONNECT_MS, expectConnectTimeout } from "./client-deadline.js"

const OK = JSON.stringify({ v: 1, ok: true })
const PROTOCOL_CLOSE = 4003
const RESET = "ECONNRESET" as const
/** How long the client waits for a socket's end before it terminates the socket. */
const CLOSE_WAIT_MS = 5000

afterEach(() => {
  jest.useRealTimers()
})

interface Open {
  readonly association: UdpAssociation
  readonly socket: PlayedWebSocket
}

/** A relay client whose every carrier is one played WebSocket answering the open with `reply`. */
function fixture(
  reply: string | null = OK,
  faults?: AdapterFaults,
  options: { token?: string; connectTimeoutMs?: number } = {},
) {
  const socket = new PlayedWebSocket(reply, faults)
  const urls: string[] = []
  const relay = createRelayConnect({
    endpoint: "https://relay.example/",
    getToken: () => options.token ?? "fixture",
    webSocket: (url) => {
      urls.push(url)
      return socket
    },
    connectTimeoutMs: options.connectTimeoutMs,
  })
  return { relay, socket, urls }
}

async function timedOutOpen(faults?: AdapterFaults) {
  const run = fixture(null, faults, { connectTimeoutMs: CONNECT_MS })
  jest.useFakeTimers()
  const opening = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  await expectConnectTimeout(run.socket.asked, opening)
  return run
}

/** An inbound frame from `address`:`port`. */
function inbound(family: UdpFamily, address: number[], port: number, payload: Uint8Array) {
  const frame = new Uint8Array(4 + address.length + payload.byteLength)
  frame[1] = family
  new DataView(frame.buffer).setUint16(2, port)
  frame.set(address, 4)
  frame.set(payload, 4 + address.length)
  return frame
}

const EMPTY_DATAGRAM = inbound(UdpFamily.V4, [8, 8, 8, 8], 7, new Uint8Array(0))

test("the open names the family and the token, on the UDP route", async () => {
  const run = fixture()
  const association = await run.relay.datagram.open(UdpFamily.V6, new AbortController().signal)
  expect(run.urls).toEqual(["wss://relay.example/v1/udp"])
  expect(JSON.parse(run.socket.frames[0] as string)).toEqual({
    v: 1,
    token: "fixture",
    family: 6,
  })
  association.close()
  expect(await association.closed).toBeUndefined()
  expect(run.socket.closes).toEqual([1000])
  await run.relay.close()
})

test("a refused open rejects with the refusal's code", async () => {
  const run = fixture(JSON.stringify({ v: 1, ok: false, code: "relay-auth" }))
  const opening = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  await expect(opening).rejects.toMatchObject({ code: "EACCES" })
  await run.relay.close()
})

test("an open with no reply times out at the connect deadline", async () => {
  const run = await timedOutOpen()
  await run.relay.close()
})

test("a revoked relay refuses new associations and resets open ones", async () => {
  const run = fixture()
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  run.relay.revoke()
  expect(await association.closed).toMatchObject({ code: "ECONNRESET" })
  const after = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  await expect(after).rejects.toMatchObject({ code: "EACCES" })
  await run.relay.close()
})

test("aborting after the open resets the association", async () => {
  const run = fixture()
  const controller = new AbortController()
  const association = await run.relay.datagram.open(UdpFamily.V4, controller.signal)
  controller.abort()
  expect(await association.closed).toMatchObject({ code: "ECONNRESET" })
  await run.relay.close()
})

test("datagrams cross both ways with their peers", async () => {
  const run = fixture()
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  const received: [unknown, Uint8Array][] = []
  association.onDatagram((from, bytes) => received.push([from, bytes.slice()]))
  const payload = new TextEncoder().encode("ping")
  expect(
    association.trySend({ host: "93.184.216.34", port: 7, names: ["echo.example"] }, payload),
  ).toBe(true)
  expect(run.socket.frames[1]).toEqual(
    encodeDatagram(
      UdpFamily.V4,
      { host: "93.184.216.34", port: 7, names: ["echo.example"] },
      payload,
    ),
  )
  run.socket.receive(inbound(UdpFamily.V4, [93, 184, 216, 34], 7, payload).buffer)
  expect(run.socket.uncaught).toEqual([])
  expect(received).toEqual([[{ address: "93.184.216.34", port: 7, family: "IPv4" }, payload]])
  association.close()
  await run.relay.close()
})

test("an IPv6 peer on an IPv4 association is refused before it is framed", async () => {
  const run = fixture()
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  const payload = new Uint8Array(1)
  expect(() => association.trySend({ host: "2001:db8::1", port: 7 }, payload)).toThrow(
    expect.objectContaining({ code: "EACCES" }),
  )
  // Nothing reached the carrier, and the association still sends; a mapped IPv4 peer is IPv4.
  expect(run.socket.frames).toHaveLength(1)
  expect(association.trySend({ host: "::ffff:93.184.216.34", port: 7 }, payload)).toBe(true)
  expect(run.socket.frames[1]).toEqual(
    encodeDatagram(UdpFamily.V4, { host: "93.184.216.34", port: 7 }, payload),
  )
  expect(run.socket.closes).toEqual([])
  association.close()
  await run.relay.close()
})

test("a malformed or oversize inbound frame is a protocol close", async () => {
  for (const frame of [
    new Uint8Array([0, 5, 0, 7, 1, 2, 3, 4]),
    inbound(UdpFamily.V4, [1, 2, 3, 4], 7, new Uint8Array(MAX_MESSAGE_BYTES)),
    inbound(UdpFamily.V4, [1, 2, 3, 4], 7, new Uint8Array(MAX_IPV4_PAYLOAD_BYTES + 1)),
  ]) {
    const run = fixture()
    const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
    run.socket.receive(frame)
    expect(run.socket.uncaught).toEqual([])
    expect(await association.closed).toMatchObject({ code: "ECONNRESET" })
    expect(run.socket.closes).toEqual([PROTOCOL_CLOSE])
    await run.relay.close()
  }
})

test("an answer that is not the relay's ends the open and its socket", async () => {
  const run = fixture("<!doctype html>")
  const opening = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  await expect(opening).rejects.toMatchObject({ code: "ECONNRESET" })
  await run.relay.close()
  expect(run.socket.uncaught).toEqual([])
  expect(run.socket.closes).toEqual([PROTOCOL_CLOSE])
})

const failingHandlers = {
  "an error of its own": () => {
    throw new Error("The program fails")
  },
  "the client's error for a wrong target": (association: UdpAssociation) => {
    association.trySend({ host: "2001:db8::1", port: 7 }, new Uint8Array(0))
  },
}
for (const [what, handle] of Object.entries(failingHandlers))
  test(`a handler that throws ${what} ends the association and its socket`, async () => {
    const run = fixture()
    const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
    association.onDatagram(() => handle(association))
    run.socket.receive(EMPTY_DATAGRAM)
    expect(run.socket.uncaught).toEqual([])
    expect(await association.closed).toMatchObject({ code: "ECONNRESET" })
    await run.relay.close()
    expect(run.socket.closes).toEqual([PROTOCOL_CLOSE])
  })

test("a socket that refuses every close holds nothing up", async () => {
  const silent = await timedOutOpen({ refusal })
  await silent.relay.close()
  jest.useRealTimers()

  const broken = fixture(OK, { refusal })
  const first = await broken.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  broken.socket.receive(new Uint8Array(0))
  expect(await first.closed).toMatchObject({ code: "ECONNRESET" })
  await broken.relay.close()

  const closing = fixture(OK, { refusal })
  const second = await closing.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  second.close()
  expect(await second.closed).toBeUndefined()
  await closing.relay.close()
  expect(silent.socket.uncaught.concat(broken.socket.uncaught)).toEqual([])
})

/** What ends an open association, and the failure it ends with. */
const endings = {
  "a close": { end: ({ association }: Open) => association.close(), code: undefined },
  "a broken frame": { end: ({ socket }: Open) => socket.receive(new Uint8Array(0)), code: RESET },
  "an error": { end: ({ socket }: Open) => socket.fail(), code: RESET },
}
for (const [what, terminate] of Object.entries(terminations))
  for (const [cause, { end, code }] of Object.entries(endings))
    test(`after ${cause}, a socket that refuses to close and has ${what} is let go of once`, async () => {
      const terminated = mock(terminate)
      const run = fixture(OK, { refusal, terminate: terminate && terminated })
      const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
      jest.useFakeTimers()
      end({ association, socket: run.socket })
      expect(run.socket.detached).toBe(1)
      association.close()
      expect((await association.closed)?.code).toBe(code)
      await run.relay.close()
      expect(run.socket.uncaught).toEqual([])
      expect(run.socket.detached).toBe(1)
      expect(terminated).toHaveBeenCalledTimes(terminate ? 1 : 0)
      expect(jest.getTimerCount()).toBe(0)
    })

test("an open socket that refuses to close is let go of, also before listen has returned", async () => {
  const run = fixture(null, { refusal, isOpen: true }, { token: LONG_TOKEN })
  const opening = run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  await expect(opening).rejects.toMatchObject({ code: "EACCES" })
  await run.relay.close()
  expect(run.socket.detached).toBe(1)
})

test("a terminate that throws in the end holds nothing up", async () => {
  const terminate = mock(terminations["a terminate that throws"])
  const run = fixture(OK, { isSilent: true, terminate })
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  jest.useFakeTimers()
  association.close()
  expect(terminate).not.toHaveBeenCalled()
  jest.advanceTimersByTime(CLOSE_WAIT_MS)
  await run.relay.close()
  expect(terminate).toHaveBeenCalledTimes(1)
  expect(run.socket.detached).toBe(1)
})

test("the relay sees why a client gave up, over a real socket", async () => {
  const closed = Promise.withResolvers<number>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, own) =>
      own.upgrade(request) ? undefined : new Response(null, { status: 400 }),
    websocket: {
      message: (ws, data) => void ws.send(typeof data === "string" ? OK : new Uint8Array(1)),
      close: (_, code) => closed.resolve(code),
    },
  })
  try {
    const relay = createRelayConnect({ endpoint: server.url, getToken: () => "fixture" })
    const association = await relay.datagram.open(UdpFamily.V4, new AbortController().signal)
    association.trySend({ host: "93.184.216.34", port: 7 }, new Uint8Array(0))
    expect(await association.closed).toMatchObject({ code: "ECONNRESET" })
    await relay.close()
    expect(await closed.promise).toBe(PROTOCOL_CLOSE)
  } finally {
    await server.stop(true)
  }
})

test("a carrier over its threshold refuses sends until it drains", async () => {
  const run = fixture()
  const association = await run.relay.datagram.open(UdpFamily.V4, new AbortController().signal)
  const target = { host: "93.184.216.34", port: 7 }
  run.socket.bufferedAmount = HIGH_WATER_BYTES + 1
  expect(association.trySend(target, new Uint8Array(1))).toBe(false)
  const drained = association.writable()
  run.socket.bufferedAmount = 0
  await drained
  expect(association.trySend(target, new Uint8Array(1))).toBe(true)
  association.close()
  await run.relay.close()
})

test("the largest frame carries the largest payload and metadata in the route's cap", () => {
  const name = (letter: string) =>
    Array.from({ length: 4 }, () => letter.repeat(63))
      .join(".")
      .slice(0, MAX_NAME_BYTES)
  const names = [name("a"), name("b")]
  expect(names[0]!.length).toBe(MAX_NAME_BYTES)
  const target = { host: "2001:db8::1", port: 65535, names }
  const frame = encodeDatagram(UdpFamily.V6, target, new Uint8Array(MAX_PAYLOAD_BYTES))
  expect(frame.byteLength).toBe(MAX_MESSAGE_BYTES)
  expect(() => encodeDatagram(UdpFamily.V6, target, new Uint8Array(MAX_PAYLOAD_BYTES + 1))).toThrow(
    RelayConnectError,
  )
  const back = parseInbound(
    inbound(
      UdpFamily.V6,
      [0x20, 1, 0xd, 0xb8].concat(Array(11).fill(0), [1]),
      65535,
      new Uint8Array(MAX_PAYLOAD_BYTES),
    ),
  )
  expect(back.from).toEqual({
    address: "2001:db8::1",
    port: 65535,
    family: "IPv6",
  })
  expect(back.payload.byteLength).toBe(MAX_PAYLOAD_BYTES)
})

test("a datagram to an IPv4 peer carries at most the IPv4 payload, from either family", () => {
  const largest = new Uint8Array(MAX_IPV4_PAYLOAD_BYTES)
  const over = new Uint8Array(MAX_IPV4_PAYLOAD_BYTES + 1)
  for (const [family, host] of [
    [UdpFamily.V4, "93.184.216.34"],
    [UdpFamily.V6, "93.184.216.34"],
    [UdpFamily.V6, "::ffff:93.184.216.34"],
  ] as const) {
    const target = { host, port: 7 }
    expect(() => encodeDatagram(family, target, largest)).not.toThrow()
    expect(() => encodeDatagram(family, target, over)).toThrow(
      expect.objectContaining({ code: "EACCES" }),
    )
  }
  // An IPv6 peer takes 20 bytes more, and the IPv4 limit inbound too.
  expect(() => encodeDatagram(UdpFamily.V6, { host: "2001:db8::1", port: 7 }, over)).not.toThrow()
  expect(parseInbound(inbound(UdpFamily.V4, [1, 2, 3, 4], 7, largest)).payload.byteLength).toBe(
    MAX_IPV4_PAYLOAD_BYTES,
  )
})

test("a target the relay would refuse is refused before it is framed", () => {
  const payload = new Uint8Array(1)
  for (const target of [
    { host: "echo.example", port: 7 },
    { host: "93.184.216.34", port: 0 },
    { host: "93.184.216.34", port: 7, names: ["a", "b", "c"] },
    { host: "93.184.216.34", port: 7, names: ["10.0.0.1"] },
  ])
    expect(() => encodeDatagram(UdpFamily.V6, target, payload)).toThrow(RelayConnectError)
})
