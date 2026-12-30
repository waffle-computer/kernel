/** `./preview` in front of a server in here, as a product uses it. Its own tests have a server that is played. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { routeTo } from "../../../kernel/preview/route.ts"
import { PreviewRouter } from "../../../preview/preview.ts"
import type {
  PreviewHostExchange,
  PreviewHostOptions,
  PreviewHostOutput,
  PreviewHostRelay,
} from "../../../preview/preview-host.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { bytesOf, Place, textOf, until } from "./place.ts"
import { serverOf } from "./product.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const PORT = 3000
/** More than a connection holds. */
const LARGE = 1 << 21
const ORIGIN = "https://preview.example.test"
const RESET = -NetErrno.CONNRESET
const SHORT_MS = 50
const running: Place[] = []
afterEach(async () => {
  for (const { outside } of running.splice(0)) await outside.stop()
})

async function begun(options: Partial<PreviewHostOptions> = {}) {
  const place = await Place.open()
  running.push(place)
  const server = place.process().listen(PORT)
  const router = new PreviewRouter({ originForPort: () => ORIGIN })
  router.register(PORT, serverOf(routeTo(place.outside, server.listener)))
  return { server, router, relay: await router.bindHost({ port: PORT, ...options }) }
}
const upload = (signal?: AbortSignal): Request =>
  new Request(`${ORIGIN}/upload`, {
    method: "POST",
    body: new Uint8Array(LARGE),
    ...(signal && { signal }),
  })
const ask = (relay: PreviewHostRelay, request: Request): Promise<Response> =>
  relay.fetch(relay.authorization, request)
const socketAt = (path: string, headers: readonly [string, string][]) => ({
  url: ORIGIN + path,
  method: "GET",
  headers: Array.from(headers),
})
const UPGRADE: readonly [string, string][] = [
  ["Connection", "Upgrade"],
  ["Upgrade", "websocket"],
]

// The server hasn't read a large upload, and somebody gives up.

test("a server that is too slow with its answer hears of a reset", async () => {
  const { server, relay } = await begun({ headTimeoutMs: SHORT_MS })
  const answer = ask(relay, upload())
  const peer = await server.accept()
  await expect(answer).rejects.toThrow("timed out waiting for response headers")
  expect((await peer.rest()).end).toBe(RESET)
})

test("so does one whose relay was closed", async () => {
  const { server, relay } = await begun()
  const answer = ask(relay, upload())
  const peer = await server.accept()
  relay.close()
  await expect(answer).rejects.toThrow("Preview host relay closed")
  expect((await peer.rest()).end).toBe(RESET)
})

test("so does one whose request was given up", async () => {
  const { server, relay } = await begun()
  const abort = new AbortController()
  const answer = ask(relay, upload(abort.signal))
  const peer = await server.accept()
  abort.abort()
  await expect(answer).rejects.toThrow("aborted")
  expect((await peer.rest()).end).toBe(RESET)
})

test("so does one when the host has ended the exchange", async () => {
  const { server, relay } = await begun()
  const said: PreviewHostOutput[] = []
  const exchange: PreviewHostExchange = {
    onmessage: null,
    close() {},
    postMessage: (message) => void said.push(message),
  }
  const body = new ArrayBuffer(LARGE)
  const over = relay.dispatch(
    { type: "http", authorization: relay.authorization, headers: [], body, ...POST },
    exchange,
  )
  const peer = await server.accept()
  exchange.onmessage!({ type: "end" })
  await over
  expect((await peer.rest()).end).toBe(RESET)
  expect(said.map(({ type }) => type)).toEqual(["error"])
})
const POST = { url: `${ORIGIN}/upload`, method: "POST" }

test("a new server for the port ends what the old one still does", async () => {
  const { server, router, relay } = await begun()
  const answer = ask(relay, upload())
  const peer = await server.accept()
  router.register(PORT, { request: () => false, connect: () => null })
  await expect(answer).rejects.toThrow("Preview host relay closed")
  expect((await peer.rest()).end).toBe(RESET)
})

// Answers and upgrades

for (const [status, head] of [
  [204, "204 No Content"],
  [205, "205 Reset Content"],
  [304, "304 Not Modified"],
  [200, "200 OK\r\nContent-Length: 0"],
] as const)
  test(`an answer ${status} counts before the upload was read, and is no reset`, async () => {
    const { server, relay } = await begun()
    const answer = ask(relay, upload())
    const peer = await server.accept()
    peer.send(bytesOf(`HTTP/1.1 ${head}\r\n\r\n`))
    const response = await answer
    expect([response.status, await response.text()]).toEqual([status, ""])
    expect((await peer.rest()).end).toBe(0)
  })

test("a server sees the public name in a request and its own in an upgrade", async () => {
  const { server, relay } = await begun()
  const answer = ask(relay, new Request(`${ORIGIN}/name`))
  const first = await server.accept()
  await first.start(`GET /name HTTP/1.1\r\nhost: ${new URL(ORIGIN).host}\r\n`)
  first.send(bytesOf("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"))
  expect(await (await answer).text()).toBe("ok")

  const said: string[] = []
  const socket = relay.connect(
    relay.authorization,
    socketAt("/ws", UPGRADE.concat([["Origin", ORIGIN]])),
    { data: (bytes) => void said.push(textOf(bytes)), end() {}, error() {} },
  )!
  const second = await server.accept()
  await second.start(
    `GET /ws HTTP/1.1\r\nHost: localhost:${PORT}\r\nOrigin: http://localhost:${PORT}\r\n`,
  )
  second.send(bytesOf("HTTP/1.1 101 Switching Protocols\r\n\r\nhello"))
  await until(() => said.join("").endsWith("\r\n\r\nhello"))
  // All of it comes, and then the end.
  void socket.write(new Uint8Array(LARGE).fill(1))
  socket.close()
  const { bytes, end } = await second.rest()
  expect([bytes.filter((byte) => byte === 1).length, end]).toEqual([LARGE, 0])
})

test("a foreign page opens no connection", async () => {
  const { server, relay } = await begun()
  const sink = { data() {}, end() {}, error() {} }
  for (const origin of ["https://evil.example.test", "null", `http://localhost:${PORT}`])
    expect(() =>
      relay.connect(
        relay.authorization,
        socketAt("/ws", UPGRADE.concat([["Origin", origin]])),
        sink,
      ),
    ).toThrow("Unauthorized preview upgrade Origin")
  const other = { ...relay.authorization, capability: crypto.randomUUID() }
  expect(() => relay.connect(other, socketAt("/ws", UPGRADE), sink)).toThrow("Unauthorized")
  await expect(relay.fetch(other, new Request(ORIGIN))).rejects.toThrow("Unauthorized")
  await Bun.sleep(SHORT_MS)
  expect(server.hasNobody()).toBe(true)
})

test("a server that has gone is not there any more", async () => {
  const { server, relay } = await begun()
  server.close()
  await expect(ask(relay, new Request(ORIGIN))).rejects.toThrow(`No preview server on port ${PORT}`)
})
