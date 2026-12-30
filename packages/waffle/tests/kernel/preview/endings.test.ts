/**
 * What a server gets for its next writes when the page has ended a connection, in every way that there is. As on Linux: after
 * a plain end one write is accepted and the next one is `EPIPE`, after a reset the first is `ECONNRESET`.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { PreviewRequest, ResponseHead } from "../../../browser/net/http1.ts"
import type { RuntimeNetworkListenerRoute } from "../../../kernel/page/types/network.ts"
import { routeTo } from "../../../kernel/preview/route.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { bytesOf, type Peer, Place, until } from "./place.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const PORT = 3000
/** More than a connection holds, so some of it waits in the page. */
const LARGE = 300_000
const ONE = new Uint8Array([1])
const GET: PreviewRequest = { method: "GET", target: "/", headers: [], body: null }
const POST: PreviewRequest = { ...GET, method: "POST", body: new Uint8Array(LARGE) }
const ANSWER = bytesOf("HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nx")
const HALF_ANSWER = bytesOf("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nx")
const REFUSED = new Error("no more")
const running: Place[] = []
afterEach(async () => {
  for (const { outside } of running.splice(0)) await outside.stop()
})

/** Writes down how it ended. What a way needs besides is set by the way. */
class Sink {
  readonly said: string[] = []
  readonly signal: AbortController = new AbortController()
  isGiven = false
  onHead = (): void => {}
  onData = (): void | Promise<void> => {}
  head(_: ResponseHead): void {
    this.onHead()
  }
  data(): void | Promise<void> {
    this.isGiven = true
    return this.onData()
  }
  end(): void {
    this.said.push("end")
  }
  error(message: string): void {
    this.said.push(message)
  }
}
interface Scene {
  readonly route: RuntimeNetworkListenerRoute
  readonly sink: Sink
  /** The server's side, once it has accepted. */
  readonly accepted: () => Promise<Peer>
}
interface Way {
  readonly what: string
  /** Connects, and ends it. */
  end(scene: Scene): Promise<Peer>
  readonly isReset: boolean
  /** What the page is told. */
  readonly said: readonly string[]
}
const connect = ({ route, sink }: Scene) => route.connect(sink, { signal: sink.signal.signal })!
const request = ({ route, sink }: Scene, asked = GET): boolean =>
  route.request(asked, sink, { signal: sink.signal.signal })
const fail = (): never => {
  throw REFUSED
}

const WAYS: readonly Way[] = [
  {
    what: "a close",
    async end(scene) {
      const line = connect(scene)
      const peer = await scene.accepted()
      line.close()
      return peer
    },
    isReset: false,
    said: [],
  },
  {
    what: "a whole answer",
    async end(scene) {
      request(scene)
      const peer = await scene.accepted()
      await peer.start("\r\n\r\n")
      peer.send(ANSWER)
      return peer
    },
    isReset: false,
    said: ["end"],
  },
  {
    what: "a whole answer before all of the request was sent",
    async end(scene) {
      request(scene, POST)
      const peer = await scene.accepted()
      peer.send(ANSWER)
      return peer
    },
    isReset: false,
    said: ["end"],
  },
  {
    what: "an abort of a connection",
    async end(scene) {
      connect(scene)
      const peer = await scene.accepted()
      scene.sink.signal.abort()
      return peer
    },
    isReset: true,
    said: [],
  },
  {
    what: "an abort of a request",
    async end(scene) {
      request(scene)
      const peer = await scene.accepted()
      scene.sink.signal.abort()
      return peer
    },
    isReset: true,
    said: [],
  },
  {
    what: "an abort while the answer comes",
    async end(scene) {
      scene.sink.onData = () => scene.sink.signal.abort()
      request(scene)
      const peer = await scene.accepted()
      peer.send(HALF_ANSWER)
      return peer
    },
    isReset: true,
    said: [],
  },
  {
    what: "a receipt that is refused",
    async end(scene) {
      scene.sink.onData = () => Promise.reject(REFUSED)
      connect(scene)
      const peer = await scene.accepted()
      peer.send(ONE)
      return peer
    },
    isReset: true,
    said: ["Error: no more"],
  },
  {
    what: "a receipt that is refused after the close, while bytes still go out",
    async end(scene) {
      const receipt = Promise.withResolvers<void>()
      scene.sink.onData = () => receipt.promise
      const line = connect(scene)
      void line.write(new Uint8Array(LARGE))
      const peer = await scene.accepted()
      peer.send(ONE)
      await until(() => scene.sink.isGiven)
      line.close()
      receipt.reject(REFUSED)
      return peer
    },
    isReset: true,
    said: ["Error: no more"],
  },
  {
    what: "an abort, after which a receipt is refused",
    async end(scene) {
      const receipt = Promise.withResolvers<void>()
      scene.sink.onData = () => receipt.promise
      connect(scene)
      const peer = await scene.accepted()
      peer.send(ONE)
      await until(() => scene.sink.isGiven)
      scene.sink.signal.abort()
      receipt.reject(REFUSED)
      return peer
    },
    isReset: true,
    said: [],
  },
  {
    what: "a sink that throws at the bytes",
    async end(scene) {
      scene.sink.onData = fail
      const line = connect(scene)
      const peer = await scene.accepted()
      peer.send(ONE)
      await until(() => scene.sink.said.length > 0)
      // For nobody.
      void line.write(ONE)
      line.close()
      return peer
    },
    isReset: true,
    said: ["Error: no more"],
  },
  {
    what: "a sink that throws at the head of an answer",
    async end(scene) {
      scene.sink.onHead = fail
      request(scene)
      const peer = await scene.accepted()
      peer.send(ANSWER)
      return peer
    },
    isReset: true,
    // The reader of the answer words it.
    said: ["no more"],
  },
]

/** The first error of a write, and what the next one gets. Before the page has ended the connection, some find room. */
async function errorsOf(peer: Peer): Promise<number[]> {
  let error = 0
  await until(() => (error = peer.send(ONE)) < 0, "a write that fails")
  return [error, peer.send(ONE)]
}
for (const { what, end, isReset, said } of WAYS)
  test(`the server's next writes after ${what}`, async () => {
    const place = await Place.open()
    running.push(place)
    const server = place.process().listen(PORT)
    const sink = new Sink()
    const route = routeTo(place.outside, server.listener)
    const peer = await end({ route, sink, accepted: () => server.accept() })
    if (!isReset) {
      // It has read everything, and nobody has reset the connection.
      expect((await peer.rest()).end).toBe(0)
      expect(peer.send(ONE)).toBe(ONE.length)
    }
    const first = isReset ? -NetErrno.CONNRESET : -Errno.PIPE
    expect(await errorsOf(peer)).toEqual([first, -Errno.PIPE])
    expect(sink.said).toEqual(Array.from(said))
  })

test("after a close nothing more is sent, whatever is written, and a second close does nothing", async () => {
  const place = await Place.open()
  running.push(place)
  const server = place.process().listen(PORT)
  const sink = new Sink()
  const line = routeTo(place.outside, server.listener).connect(sink, {})!
  void line.write(bytesOf("all"))
  line.close()
  const gone = new Uint8Array(1)
  structuredClone(gone.buffer, { transfer: [gone.buffer] })
  await line.write(gone)
  await line.write(ONE)
  line.close()
  const { bytes, end } = await (await server.accept()).rest()
  expect([Buffer.from(bytes).toString(), end, sink.said]).toEqual(["all", 0, []])
})
