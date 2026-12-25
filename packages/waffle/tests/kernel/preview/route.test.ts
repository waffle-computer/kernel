/** What the page and a server hear of each other, over the way that `routeTo` gives. */
import { heapStats } from "bun:jsc"
import { afterEach, expect, spyOn, test } from "bun:test"
import { getEventListeners } from "node:events"
import type { PreviewRequest, ResponseHead } from "../../../browser/net/http1.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { routeTo } from "../../../kernel/preview/route.ts"
import type { RuntimeNetworkListenerRoute } from "../../../kernel/page/types/network.ts"
import type { PreviewConnection } from "../../../preview/connection.ts"
import type { PreviewServer } from "../../../preview/preview.ts"
import { Domain, Errno, NetErrno, newAddress, P, Shut, SocketType } from "../core.ts"
import { bytesOf, Place, type Server, textOf, until } from "./place.ts"

const PORT = 3000
/** More than a connection holds. */
const LARGE = 300_000
const GET: PreviewRequest = { method: "GET", target: "/", headers: [], body: null }
const GONE = "no server listens on this port any more"
const RESET = -NetErrno.CONNRESET
const running: Place[] = []
afterEach(async () => {
  for (const { outside } of running.splice(0)) await outside.stop()
})

async function begun() {
  const place = await Place.open()
  running.push(place)
  const program = place.process()
  const server = program.listen(PORT)
  return { place, program, server, route: routeTo(place.outside, server.listener) }
}
/** Writes down all that it hears. */
class Heard {
  readonly said: string[] = []
  readonly heads: ResponseHead[] = []
  readonly chunks: Uint8Array[] = []
  /** What `data` answers. */
  receipt: Promise<void> | undefined
  onData = (): void => {}
  head(head: ResponseHead): void {
    this.heads.push(head)
  }
  data(bytes: Uint8Array): void | Promise<void> {
    this.chunks.push(bytes)
    this.onData()
    return this.receipt
  }
  end(): void {
    this.said.push("end")
  }
  error(message: string): void {
    this.said.push(message)
  }
  text(): string {
    return textOf(Buffer.concat(this.chunks))
  }
  isOver = (): boolean => this.said.length > 0
}
/** Long enough for whatever would still come. */
const settle = (): Promise<void> => Bun.sleep(60)
const large = (): Uint8Array => new Uint8Array(LARGE).map((_, at) => at % 251)
const respond = (body: string): Uint8Array =>
  bytesOf(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`)

// Requests

test("a request comes to the server, and its answer to the sink", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const body = bytesOf("body")
  const request = { method: "POST", target: "/a?b=c", headers: [["X-One", "1"]], body }
  const host = "preview.example.test"
  expect(route.request(request as PreviewRequest, heard, { host })).toBe(true)
  // It is the caller's again at once.
  body.fill(0)
  const peer = await server.accept()
  await peer.start(
    `POST /a?b=c HTTP/1.1\r\nhost: ${host}\r\nX-One: 1\r\ncontent-length: 4\r\nconnection: close\r\n\r\nbody`,
  )
  peer.send(respond("hello"))
  await until(heard.isOver)
  expect([heard.heads[0]!.status, heard.text(), heard.said]).toEqual([200, "hello", ["end"]])
  expect(await peer.rest()).toMatchObject({ end: 0 })
})

test("an answer to HEAD has no body, whatever its length says", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  route.request({ ...GET, method: "HEAD" }, heard)
  const peer = await server.accept()
  await peer.start("host: localhost:3000\r\n")
  peer.send(bytesOf("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n"))
  await until(heard.isOver)
  expect(heard.said).toEqual(["end"])
})

test("a server that answers early ends the request, although it never reads the rest", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  route.request({ ...GET, method: "POST", body: large() }, heard)
  const peer = await server.accept()
  peer.send(bytesOf("HTTP/1.1 204 No Content\r\n\r\n"))
  await until(heard.isOver)
  expect(heard.said).toEqual(["end"])
  const { bytes } = await peer.rest()
  expect(bytes.length).toBeLessThan(LARGE)
})

test("a request that is given up resets the server, and nobody hears more", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const abort = new AbortController()
  route.request({ ...GET, method: "POST", body: large() }, heard, { signal: abort.signal })
  const peer = await server.accept()
  await peer.start("content-length: 300000")
  abort.abort()
  const { bytes, end } = await peer.rest()
  expect([end, bytes.length < LARGE]).toEqual([RESET, true])
  peer.send(respond("late"))
  await settle()
  expect([heard.said, heard.heads, heard.chunks]).toEqual([[], [], []])
})

test("a request that its own sink gives up says nothing more, also of what has come already", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const abort = new AbortController()
  heard.onData = () => abort.abort()
  route.request(GET, heard, { signal: abort.signal })
  const peer = await server.accept()
  await peer.start("\r\n\r\n")
  const chunked = "2\r\nab\r\n2\r\ncd\r\n0\r\n\r\n"
  peer.send(bytesOf(`HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`))
  await until(() => heard.chunks.length > 0)
  await settle()
  expect([heard.text(), heard.said]).toEqual(["ab", []])
  expect(await peer.rest()).toMatchObject({ end: RESET })
})

test("one that was given up before it began sends nothing", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  expect(route.request(GET, heard, { signal: AbortSignal.abort() })).toBe(true)
  await settle()
  expect([server.hasNobody(), heard.said]).toEqual([true, []])
  server.close()
  expect(route.request(GET, heard, { signal: AbortSignal.abort() })).toBe(false)
})

const CUT = [
  ["without a word", "", "the server closed the connection without a response"],
  [
    "in the middle",
    "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\nhalf",
    "the server closed the connection mid-response",
  ],
] as const
for (const [when, said, message] of CUT)
  test(`a server that closes ${when} is an error, said once`, async () => {
    const { server, route } = await begun()
    const heard = new Heard()
    route.request(GET, heard)
    const peer = await server.accept()
    await peer.start("\r\n\r\n")
    peer.send(bytesOf(said))
    peer.close()
    await until(heard.isOver)
    await settle()
    expect(heard.said).toEqual([message])
  })

test("a wrong request throws, and nobody connects", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  for (const wrong of [
    { ...GET, target: "/a b" },
    { ...GET, method: "GET /x HTTP/1.1\r\nhost: y\r\n\r\nGET" },
    { ...GET, headers: [["x", "1\r\ny: 2"]] as [string, string][] },
  ])
    expect(() => route.request(wrong, heard)).toThrow(TypeError)
  expect(() => route.request(GET, heard, { host: "a\r\nx: y" })).toThrow(TypeError)
  await settle()
  expect([server.hasNobody(), heard.said]).toEqual([true, []])
})

// Which server

test("a route ends with its listener, also when another one has the port", async () => {
  const { program, server, route, place } = await begun()
  server.close()
  const heard = new Heard()
  expect([route.request(GET, heard), route.connect(heard, {})]).toEqual([false, null])
  const next = program.listen(PORT)
  expect([route.request(GET, heard), route.connect(heard, {})]).toEqual([false, null])
  const other = routeTo(place.outside, next.listener)
  other.connect(heard, {})!.close()
  await next.accept()
})

test("a listener that is replaced while the caller's data is read gets no connection", async () => {
  const { program, server, route } = await begun()
  let next: Server | undefined
  const replace = (): void => {
    if (next) return
    server.close()
    next = program.listen(PORT)
  }
  const request: PreviewRequest = {
    ...GET,
    get target() {
      replace()
      return "/"
    },
  }
  expect(route.request(request, new Heard())).toBe(false)
  await settle()
  expect(next!.hasNobody()).toBe(true)
})

test("one that is replaced between the look and the connection is an error", async () => {
  const { program, server, route } = await begun()
  const heard = new Heard()
  expect(route.request(GET, heard)).toBe(true)
  // The page has not had the lock yet.
  server.close()
  const next = program.listen(PORT)
  await until(heard.isOver)
  expect([heard.said, next.hasNobody()]).toEqual([[GONE], true])
})

test("of two listeners on one port, the route of one never leads to the other", async () => {
  const { place, program, server } = await begun()
  server.close()
  // It has the port, connects to another computer in vain, and listens when somebody else does so already.
  const other = place.process()
  const { sockets } = addedTo(place.worker)
  const way = { connect: () => Promise.reject(new Error("no way")) }
  place.worker.setProc(other.slot, P.Gateway, await place.outside.gateway(way))
  const domain = Domain.INET6
  const fd = sockets.open(other.slot, domain, SocketType.STREAM, true, true)
  const file = place.worker.file(other.slot, fd)
  sockets.bind(file, { ...newAddress(), domain, port: PORT })
  const host = new Uint8Array(16).fill(9)
  const far = { ...newAddress(), domain, port: 80, isLocal: false, host }
  sockets.connect(other.slot, file, far, true)
  const wanted = program.listen(PORT)
  await settle()
  sockets.connect(other.slot, file, far, true)
  expect([sockets.listen(file, 1), sockets.listeners().length]).toEqual([0, 2])

  const heard = new Heard()
  const route = routeTo(place.outside, wanted.listener)
  // The core in TypeScript knows only the port, and can't tell the two apart.
  const isReached = place.core !== undefined
  expect(route.request(GET, heard)).toBe(isReached)
  const line = route.connect(heard, {})
  expect(line !== null).toBe(isReached)
  await settle()
  expect(sockets.accept(other.slot, file, false, true, true)).toBe(-Errno.AGAIN)
  const met = [wanted.hasNobody(), wanted.hasNobody(), wanted.hasNobody()]
  expect(met).toEqual([!isReached, !isReached, true])
  expect(heard.said).toEqual([])
  line?.close()
})

test("a port of this computer is out of reach", async () => {
  let asked = 0
  const native = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(`${++asked}`),
  })
  try {
    const { program, place } = await begun()
    const server = program.listen(native.port!)
    const route = routeTo(place.outside, server.listener)
    const heard = new Heard()
    route.request(GET, heard)
    server.close()
    await until(heard.isOver)
    expect([route.request(GET, heard), route.connect(heard, {})]).toEqual([false, null])
    expect(asked).toBe(0)
  } finally {
    await native.stop(true)
  }
})

// Raw connections

test("bytes go both ways, in order, and the end comes once", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const line = route.connect(heard, {})!
  const first = bytesOf("one ")
  void line.write(first)
  first.fill(0)
  void line.write(bytesOf("two"))
  const peer = await server.accept()
  await peer.start("one two")
  peer.send(bytesOf("three"))
  peer.close()
  await until(heard.isOver)
  void line.write(bytesOf("nobody reads this"))
  line.close()
  await settle()
  expect([heard.text(), heard.said]).toEqual(["three", ["end"]])
})

test("a close sends all that was written, and then the end", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const line = route.connect(heard, {})!
  void line.write(large())
  void line.write(bytesOf("tail"))
  line.close()
  void line.write(bytesOf("late"))
  const peer = await server.accept()
  // What it still says is for nobody, and holds nobody up.
  peer.send(bytesOf("anybody?"))
  const { bytes, end } = await peer.rest()
  expect([bytes.length, textOf(bytes.subarray(LARGE)), end]).toEqual([LARGE + 4, "tail", 0])
  expect(Buffer.from(bytes.subarray(0, LARGE)).equals(large())).toBe(true)
  await settle()
  expect([heard.chunks, heard.said]).toEqual([[], []])
})

test("whoever has heard the end hears of nothing after it", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const line = route.connect(heard, {})!
  const peer = await server.accept()
  peer.close()
  await until(heard.isOver)
  // Nobody reads any more. As with TCP, the first bytes are lost, and the next ones can't be sent.
  void line.write(bytesOf("late"))
  void line.write(bytesOf("later"))
  line.close()
  await settle()
  expect(heard.said).toEqual(["end"])
})

test("a server that goes before it has read all is an error, also after the close", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const line = route.connect(heard, {})!
  void line.write(large())
  line.close()
  const peer = await server.accept()
  peer.close()
  await until(heard.isOver)
  await settle()
  expect(heard.said).toEqual(["the server reset the connection"])
})

test("so is one that has ended its side before", async () => {
  const { place, server, route } = await begun()
  const heard = new Heard()
  const line = route.connect(heard, {})!
  void line.write(large())
  line.close()
  const peer = await server.accept()
  await settle()
  addedTo(place.worker).sockets.shutdown(peer.file, Shut.WRITE)
  peer.close()
  await until(heard.isOver)
  await settle()
  expect(heard.said).toEqual(["the server has closed the connection"])
})

test("what is written after a server has closed is lost without a word, as with TCP", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const line = route.connect(heard, {})!
  const peer = await server.accept()
  await settle()
  peer.close()
  void line.write(bytesOf("lost"))
  line.close()
  await settle()
  expect(heard.said).toEqual([])
})

for (const [what, bytes] of [
  ["read all", LARGE],
  ["read the first bytes", 1],
] as const)
  test(`a server that goes before it has ${what} is no plain end`, async () => {
    const { server, route } = await begun()
    const heard = new Heard()
    void route.connect(heard, {})!.write(new Uint8Array(bytes))
    const peer = await server.accept()
    await settle()
    peer.close()
    await until(heard.isOver)
    await settle()
    expect(heard.said).toEqual(["the server reset the connection"])
  })

for (const [what, ask, said] of [
  ["a connection", (route, heard) => route.connect(heard, {}), ""],
  ["a request", (route, heard) => route.request(GET, heard), "HTTP/1.1 200 OK\r\n\r\n"],
] satisfies [string, (route: RuntimeNetworkListenerRoute, heard: Heard) => unknown, string][])
  test(`a server waits for the slow sink of ${what}`, () => slow(ask, said))
async function slow(
  ask: (route: RuntimeNetworkListenerRoute, heard: Heard) => unknown,
  said: string,
): Promise<void> {
  const { server, route } = await begun()
  const heard = new Heard()
  const receipt = Promise.withResolvers<void>()
  heard.receipt = receipt.promise
  ask(route, heard)
  const peer = await server.accept()
  peer.send(bytesOf(said))
  let sent = 0
  const fill = async (): Promise<void> => {
    for (let count = 0; count >= 0; await Bun.sleep(5)) {
      count = peer.send(new Uint8Array(LARGE))
      if (count > 0) sent += count
    }
  }
  await fill()
  await settle()
  await fill()
  expect([heard.chunks.length, sent < LARGE]).toEqual([1, true])
  heard.receipt = undefined
  receipt.resolve()
  await until(() => Buffer.concat(heard.chunks).length === sent)
}

test("an answer in many pieces keeps nothing of those that the sink has taken", async () => {
  const { server, route } = await begun()
  let count = 0
  const sink = { head() {}, data: async () => void count++, end() {}, error() {} }
  route.request(GET, sink)
  const peer = await server.accept()
  const before = arrays()
  const head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"
  const all = bytesOf(head + "1\r\na\r\n".repeat(PIECES))
  let sent = 0
  await until(() => {
    sent += Math.max(0, peer.send(all.subarray(sent)))
    return count === PIECES
  }, "all pieces")
  expect(arrays() - before).toBeLessThan(PIECES / 10)
})
const PIECES = 50_000
function arrays(): number {
  Bun.gc(true)
  return heapStats().objectTypeCounts.Array ?? 0
}

test("a sink that refuses its bytes ends the connection with a reset, said once", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  heard.receipt = Promise.reject(new Error("no more"))
  heard.receipt.catch(() => {})
  route.connect(heard, {})
  const peer = await server.accept()
  peer.send(bytesOf("x"))
  await until(heard.isOver)
  expect(heard.said).toEqual(["Error: no more"])
  expect(await peer.rest()).toMatchObject({ end: RESET })
})

test("a connection waits for room among those that nobody has accepted", async () => {
  const { server, route } = await begun()
  const all = Array.from({ length: 20 }, () => new Heard())
  for (const [at, heard] of all.entries()) void route.connect(heard, {})!.write(bytesOf(`<${at}>`))
  const seen: string[] = []
  for (let count = 0; count < all.length; count++) {
    const peer = await server.accept()
    let text = ""
    await until(() => {
      const next = peer.look()
      if (typeof next !== "number") text += textOf(next)
      return text.endsWith(">")
    })
    seen.push(text)
    peer.close()
  }
  expect(seen.toSorted()).toEqual(all.map((_, at) => `<${at}>`).toSorted())
})

test("the types refuse a wrapper that loses the receipt or the signal", async () => {
  const { route } = await begun()
  const line = route.connect(new Heard(), {})!
  // @ts-expect-error The host would hear at once that there is room.
  const write: PreviewConnection["write"] = (bytes) => void line.write(bytes)
  // @ts-expect-error A closed relay would leave its connections behind.
  const connect: PreviewServer["connect"] = (_, sink) => route.connect(sink)
  expect([write, connect].length).toBe(2)
})

test("a write gives a receipt once its bytes have found room", async () => {
  const { server, route } = await begun()
  const line = route.connect(new Heard(), {})!
  const seen: string[] = []
  const first = line.write(bytesOf("first"))
  const second = line.write(large())
  void first.then(() => seen.push("first"))
  void second.then(() => seen.push("second"))
  const peer = await server.accept()
  await settle()
  expect(seen).toEqual(["first"])
  const reading = peer.rest()
  await second
  line.close()
  // It is over, so nothing of this waits.
  await line.write(bytesOf("late"))
  expect((await reading).bytes.length).toBe(LARGE + 5)
})

test("a receipt comes also for what is lost", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  const receipt = route.connect(heard, {})!.write(large())
  const peer = await server.accept()
  await settle()
  peer.close()
  await receipt
  await until(heard.isOver)
  expect(heard.said).toEqual(["the server reset the connection"])
})

for (const isClosed of [false, true])
  test(`an abort resets a connection that is ${isClosed ? "closed and still sends" : "open"}`, async () => {
    const { server, route } = await begun()
    const heard = new Heard()
    const abort = new AbortController()
    const line = route.connect(heard, { signal: abort.signal })!
    void line.write(large())
    if (isClosed) line.close()
    const peer = await server.accept()
    await settle()
    abort.abort()
    const { bytes, end } = await peer.rest()
    expect([end, bytes.length < LARGE]).toEqual([RESET, true])
    await settle()
    expect(heard.said).toEqual([])
  })

test("whatever is over leaves the signal alone, so a long-lived one keeps nothing", async () => {
  const { server, route } = await begun()
  const { signal } = new AbortController()
  const [raw, request] = [new Heard(), new Heard()]
  const line = route.connect(raw, { signal })!
  route.request(GET, request, { signal })
  expect(getEventListeners(signal, "abort").length).toBe(2)
  line.close()
  for (const peer of [await server.accept(), await server.accept()]) peer.close()
  await until(request.isOver)
  await until(() => getEventListeners(signal, "abort").length === 0, "no listeners")
})

test("of closed connections that still send, the oldest ends when there are too many", async () => {
  const { server, route } = await begun()
  const [open, idle] = [new Heard(), new Heard()]
  route.connect(open, {})
  const quiet = route.connect(idle, {})!
  await server.accept()
  await server.accept()
  await settle()
  const all = Array.from({ length: MOST_CLOSING + 2 }, () => new Heard())
  for (const [at, heard] of all.entries()) {
    const line = route.connect(heard, {})!
    // Also one that has nothing to say needs a socket until the server has it.
    if (at % 2) void line.write(bytesOf(`<${at}>`))
    line.close()
  }
  // It has sent everything, so it is no more one of them than the open one.
  quiet.close()
  const why = "too many closed connections still send"
  expect(all.map(({ said }) => said)).toEqual(all.map((_, at) => (at < 2 ? [why] : [])))
  const seen: string[] = []
  while (seen.length < MOST_CLOSING) {
    const peer = await server.accept()
    const { bytes, end } = await peer.rest()
    seen.push(`${textOf(bytes)} ${end}`)
    peer.close()
  }
  const right = all.map((_, at) => (at % 2 ? `<${at}> 0` : " 0")).slice(2)
  expect(seen.toSorted()).toEqual(right.toSorted())
  await settle()
  expect([server.hasNobody(), open.said, idle.said, all[2]!.said]).toEqual([true, [], [], []])
})

test("what the sink of the oldest one throws is nothing to the one that closes then", async () => {
  const reported: unknown[] = []
  const report = spyOn(globalThis, "reportError").mockImplementation(
    (error) => void reported.push(error),
  )
  try {
    const { server, route } = await begun()
    const first = new Heard()
    first.error = () => {
      throw new Error("mine")
    }
    for (let at = 0; at <= MOST_CLOSING; at++)
      route.connect(at === 0 ? first : new Heard(), {})!.close()
    // Each of the others comes to its end.
    for (let at = 0; at < MOST_CLOSING; at++) {
      const peer = await server.accept()
      expect((await peer.rest()).end).toBe(0)
      peer.close()
    }
    await until(() => reported.length > 0, "the report")
    expect(reported.map(String)).toEqual(["Error: mine"])
  } finally {
    report.mockRestore()
  }
})
/** As in `line.ts`. */
const MOST_CLOSING = 64

test("a connection that was given up before it began reaches nobody", async () => {
  const { server, route } = await begun()
  const heard = new Heard()
  void route.connect(heard, { signal: AbortSignal.abort() })!.write(bytesOf("x"))
  await settle()
  expect([server.hasNobody(), heard.said]).toEqual([true, []])
})

// The end

test("whoever still waits hears that the runtime has ended, once", async () => {
  const { place, server, route } = await begun()
  const [request, raw, unsent] = [new Heard(), new Heard(), new Heard()]
  route.request(GET, request)
  route.connect(raw, {})
  await server.accept()
  await server.accept()
  const line = route.connect(unsent, {})!
  void line.write(large())
  line.close()
  await place.outside.stop()
  for (const { isOver } of [request, raw, unsent]) await until(isOver)
  await settle()
  const message = ["the runtime has ended"]
  expect([request.said, raw.said, unsent.said]).toEqual([message, message, message])
})

test("nothing of 200 connections stays, however they end", async () => {
  const { place, server, route } = await begun()
  const before = place.worker.counts()
  for (let count = 0; count < 200; count++) {
    const heard = new Heard()
    const abort = new AbortController()
    if (count % 2) route.request(GET, heard, { signal: abort.signal })
    else route.connect(heard, {})!.close()
    if (count % 4 === 1) abort.abort()
    if (count % 4 === 1) continue
    const peer = await server.accept()
    if (count % 4 === 3) peer.send(respond("x"))
    peer.close()
    if (count % 4 === 3) await until(heard.isOver)
  }
  await until(() => {
    // Some were given up only after they were connected.
    while (!server.hasNobody());
    return Object.is(JSON.stringify(place.worker.counts()), JSON.stringify(before))
  }, "all given back").catch((error: unknown) => {
    expect(place.worker.counts()).toEqual(before)
    throw error
  })
})
