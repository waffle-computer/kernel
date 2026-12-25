/** How much of what a server has not read stays in the page, over the whole way from the host's messages to the socket. */
import { heapStats } from "bun:jsc"
import { afterEach, expect, test } from "bun:test"
import type { RuntimeNetworkListenerRoute } from "../../../kernel/page/types/network.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { routeTo } from "../../../kernel/preview/route.ts"
import { PreviewRouter } from "../../../preview/preview.ts"
import type {
  PreviewHostExchange,
  PreviewHostInput,
  PreviewHostOutput,
  PreviewHostRelay,
} from "../../../preview/preview-host.ts"
import { Errno, Kernel, MAX_SOCKETS, NetErrno, P, Socket, SocketState } from "../core.ts"
import { endAll, start } from "../page/api/rooted/product.ts"
import { type Peer, Place, Process, until } from "./place.ts"
import { serverOf } from "./product.ts"

const PORT = 3000
const ORIGIN = "https://preview.example.test"
const CHUNK = 1 << 16
/** 200 MiB. */
const UPLOAD = 3200
/** So many messages a good host sends without waiting for a pull. */
const WINDOW = 4
/** The garbage collector may find a few that nobody needs any more. */
const STRAY = 6
const LOOK_EVERY = 100
const UNREAD = "the server does not read what it is sent"
const RESET = -NetErrno.CONNRESET
/** So many wait at most until the server accepts them. The rest have no connection yet. */
const BACKLOG = 8
const LINES = BACKLOG + 4
/** Of small messages one connection holds so many that they can't be strays. */
const SMALL = 1 << 12
const MESSAGES = 64
const running: Place[] = []
afterEach(async () => {
  for (const { outside } of running.splice(0)) await outside.stop()
  await endAll()
})

async function begun() {
  const place = await Place.open()
  running.push(place)
  const program = place.process()
  const server = program.listen(PORT)
  return { place, server, relay: await relayTo(routeTo(place.outside, server.listener)) }
}
function relayTo(route: RuntimeNetworkListenerRoute): Promise<PreviewHostRelay> {
  const router = new PreviewRouter({ originForPort: () => ORIGIN })
  router.register(PORT, serverOf(route))
  return router.bindHost({ port: PORT })
}
/** The host's end of one exchange. */
class Wire implements PreviewHostExchange {
  onmessage: ((message: PreviewHostInput) => void) | null = null
  readonly said: string[] = []
  pulls = 0
  postMessage(message: PreviewHostOutput): void {
    if (message.type === "pull") this.pulls++
    else this.said.push(message.type === "error" ? message.message : message.type)
  }
  close(): void {}
  send(at: number, size = CHUNK): void {
    this.onmessage?.({ type: "data", chunk: new Uint8Array(size).fill(at) })
  }
}
const asked = ({ authorization }: PreviewHostRelay) => ({
  authorization,
  url: `${ORIGIN}/up`,
  headers: [] as [string, string][],
})
function upgrade(relay: PreviewHostRelay): Wire {
  const wire = new Wire()
  void relay.dispatch({ ...asked(relay), type: "socket", method: "GET" }, wire)
  return wire
}
function held(): number {
  Bun.gc(true)
  return heapStats().objectTypeCounts.Uint8Array ?? 0
}
const settle = (): Promise<void> => Bun.sleep(60)

const byteAt = (at: number): number => Math.floor(at / CHUNK) % 256
/** Reads it all with a rest after each piece. Answers whether each byte that it looked at was the right one. */
async function readSlowly(peer: Peer): Promise<boolean> {
  let isRight = true
  for (let from = 0; from < UPLOAD * CHUNK;) {
    const next = peer.look()
    if (typeof next !== "number") {
      isRight &&= next[0] === byteAt(from)
      from += next.length
      isRight &&= next.at(-1) === byteAt(from - 1)
    } else if (next !== -Errno.AGAIN) return false
    await Bun.sleep(1)
  }
  return isRight
}
test("an upload of 200 MB to a slow server keeps a few pieces in the page", async () => {
  const { server, relay } = await begun()
  const wire = upgrade(relay)
  const peer = await server.accept()
  await peer.start("\r\n\r\n")
  const before = held()
  const reading = readSlowly(peer)
  let most = 0
  for (let sent = 0; sent < UPLOAD; sent++) {
    await until(() => sent - wire.pulls < WINDOW, "a pull")
    wire.send(sent)
    if (sent % LOOK_EVERY === 0) most = Math.max(most, held() - before)
  }
  expect(await reading).toBe(true)
  await until(() => wire.pulls === UPLOAD, "all pulls")
  expect(most).toBeLessThanOrEqual(WINDOW + STRAY)
  expect(wire.said).toEqual(["accepted"])
}, 120_000)

test("a server that never reads loses a connection whose host goes on without the pulls", async () => {
  const { server, relay } = await begun()
  const before = held()
  const wire = upgrade(relay)
  const peer = await server.accept()
  await settle()
  let sent = 0
  while (wire.said.length < 2 && sent < 1000) wire.send(sent++)
  // One mebibyte. What the connection itself holds had no time to leave.
  expect([wire.said, sent]).toEqual([["accepted", UNREAD], 17])
  expect(await peer.rest()).toMatchObject({ end: RESET })
  await until(() => held() - before <= STRAY, "nothing held")
})

for (const [size, most] of [
  [1, 2045],
  [0, 2048],
] as const)
  test(`the bound comes also with messages of ${size} bytes, because each one costs something`, async () => {
    const { server, relay } = await begun()
    const wire = upgrade(relay)
    await server.accept()
    await settle()
    let sent = 0
    while (wire.said.length < 2 && sent < 10_000) wire.send(sent++, size)
    expect([wire.said, sent]).toEqual([["accepted", UNREAD], most + 1])
  })

test("a server that never reads gives no pull for what still waits", async () => {
  const { server, relay } = await begun()
  const wire = upgrade(relay)
  await server.accept()
  for (let sent = 0; sent < 8; sent++) wire.send(sent)
  await settle()
  expect(wire.pulls).toBeLessThan(8)
  expect(wire.said).toEqual(["accepted"])
})

for (const lines of [1, LINES])
  test(
    `nothing stays of ${lines} after the relay was closed, also of what was still on its way`,
    () => closed(lines),
    30_000,
  )
async function closed(lines: number): Promise<void> {
  const { server, relay } = await begun()
  const before = held()
  const wires = Array.from({ length: lines }, () => upgrade(relay))
  for (const [at, wire] of wires.entries()) {
    for (let sent = 0; sent < MESSAGES; sent++) wire.send(sent, SMALL)
    // These are closed already, and only still send.
    if (at % 2) wire.onmessage!({ type: "end" })
  }
  // Alone, it has nobody else whose end could wake it.
  if (lines > 1) {
    const body = new ArrayBuffer(CHUNK * 8)
    void relay.dispatch({ ...asked(relay), type: "http", method: "POST", body }, new Wire())
  }
  await settle()
  expect(held() - before).toBeGreaterThan((lines * MESSAGES) / 2)
  relay.close()
  // Nobody else does anything meanwhile that would wake the page.
  await until(() => held() - before <= STRAY, "nothing held")
  for (let count = 0; count < Math.min(lines, BACKLOG); count++) {
    const peer = await server.accept()
    expect(await peer.rest()).toMatchObject({ end: RESET })
  }
}

test("over the runtime's network the end of a relay also drops what closed connections still send", async () => {
  const { memory, at, runtime } = await start()
  const worker = new Kernel(memory, at, 0)
  const slot = worker.createHost(0)
  worker.setProc(slot, P.IsPage, 0)
  const server = new Process(worker, slot).listen(PORT)
  const network = await runtime.network()
  const [listener] = network.getListenerSnapshot()
  const relay = await relayTo(network.resolveListener(listener!.route)!)
  const wire = upgrade(relay)
  for (let sent = 0; sent < 8; sent++) wire.send(sent)
  wire.onmessage!({ type: "end" })
  const peer = await server.accept()
  await settle()
  relay.close()
  const { bytes, end } = await peer.rest()
  expect([end, bytes.length < 8 * CHUNK]).toEqual([RESET, true])
})

test("many closed connections to a server that doesn't read leave sockets for others", async () => {
  const { place, server, relay } = await begun()
  const other = place.process().listen(PORT + 1)
  const heard: string[] = []
  const wires: Wire[] = []
  for (let count = 0; count < MAX_SOCKETS + 100; count++) {
    const wire = upgrade(relay)
    wires.push(wire)
    wire.send(count)
    wire.onmessage!({ type: "end" })
    // The page gets the lock between two of them.
    if (count % 50 === 0) await Bun.sleep(1)
  }
  await until(() => used(place) < USED, "a few sockets")
  const sink = {
    data() {},
    end: () => void heard.push("end"),
    error: (why: string) => void heard.push(why),
  }
  routeTo(place.outside, other.listener).connect(sink, {})
  await (await other.accept()).send(new Uint8Array(1))
  expect(heard).toEqual([])
  expect(server.hasNobody()).toBe(false)
  expect(wires.at(-1)!.said).toEqual(["accepted", "end"])
}, 60_000)

test("they count together, whoever asks for the way to the server again", async () => {
  const { memory, at, runtime } = await start()
  const worker = new Kernel(memory, at, 0)
  const slot = worker.createHost(0)
  worker.setProc(slot, P.IsPage, 0)
  const program = new Process(worker, slot)
  program.listen(PORT)
  const network = await runtime.network()
  const [listener] = network.getListenerSnapshot()
  const heard: string[] = []
  const sink = { data() {}, end() {}, error: (why: string) => void heard.push(why) }
  const count = MAX_SOCKETS + 76
  for (let sent = 0; sent < count; sent++) {
    const line = network.resolveListener({ ...listener!.route })!.connect(sink, {})!
    void line.write(new Uint8Array(CHUNK * 2))
    line.close()
    if (sent % 50 === 0) await Bun.sleep(1)
  }
  expect(heard).toEqual(Array(count - MOST_CLOSING).fill("too many closed connections still send"))
  // Another program still gets a socket.
  program.listen(PORT + 1)
  expect(network.getListenerSnapshot().map(({ route }) => route.port)).toEqual([PORT, PORT + 1])
}, 60_000)
/** As in `line.ts`. */
const MOST_CLOSING = 64
/** Both ends of those that are closed and still send, and what the servers have. */
const USED = 200
function used(place: Place): number {
  const { sockets } = addedTo(place.page)
  let count = 0
  for (let at = 0; at < MAX_SOCKETS; at++)
    if (sockets.get(at, Socket.State) !== SocketState.FREE) count++
  return count
}
