// What network endpoints and helpers owe their peers when a guest sends nonsense, or when page code
// throws or disposes in the middle of a connect, an accept or a close.
import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import { EADDRINUSE, EALREADY, EBADF, ECONNRESET, EINVAL, EPIPE } from "../core/control/errno.js"
import { socketPollState } from "../core/wasi/poll-state.js"
import { DatagramDelivery } from "../browser/net/datagram-port.js"
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetShutdownHow,
  NetType,
  SOCKET_RECEIVE_WINDOW,
  type ConnectResult,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js"
import { NetHelper, type NetHelperHooks } from "../browser/net/helper.js"
import type { LoopbackSocket, SocketSink } from "../browser/net/loopback-socket.js"
import { NetNamespace, TCP_INVALID, TCP_PIPE, TCP_RESET } from "../browser/net/namespace.js"
import {
  BacklogOutcome,
  IpFamily,
  SocketCallResult,
  SocketState,
} from "../browser/net/net-constants.js"
import { FETCH, FETCH_WINDOW, Kind, MAX_RECORD, OK } from "../browser/net/protocol.js"
import { CAPACITY, createRing, RingReader, RingWriter } from "../browser/net/ring.js"
import { readSocketEpollSlot } from "../vfs/kernel/socket-epoll-slab.js"
import { PathCleanup, type HelperPaths, type SocketScope } from "../browser/net/unix-paths.js"

const LOCAL = { address: "127.0.0.1", family: IpFamily.V4 } as const
const KEY = { rootIno: 1, mountKey: 1, ino: 1 }
const NAME = "\0name"
const PORT = 8080
const TCP_ADDRESS = { domain: NetDomain.INET4, address: "127.0.0.1", port: PORT } as const
const silent: SocketSink = { data() {}, end() {} }

const fail = (name: string) => () => {
  throw new Error(name)
}

/** Ends whatever a test opened, newest first. */
async function scope(run: (own: (close: () => void) => void) => Promise<void> | void) {
  const closes: (() => void)[] = []
  try {
    await run((close) => closes.unshift(close))
  } finally {
    for (const close of closes) close()
  }
}

function socket(table: KernelSocketTable, domain: number): KernelSocketEndpoint {
  const created = table.createSocket(domain as never, NetType.STREAM, NetProtocol.DEFAULT)
  if ("error" in created) throw new Error(`socket: ${created.error}`)
  return created
}

type Transport = readonly [
  name: string,
  domain: number,
  bind: (table: KernelSocketTable, end: KernelSocketEndpoint) => number,
  connect: (table: KernelSocketTable, end: KernelSocketEndpoint) => ConnectResult,
]

const transports: readonly Transport[] = [
  [
    "a TCP",
    NetDomain.INET4,
    (table, end) => table.bindTcp(end, TCP_ADDRESS),
    (table, end) => table.connectTcp(end, TCP_ADDRESS),
  ],
  [
    "an abstract",
    NetDomain.UNIX,
    (table, end) => table.bindUnixAbstract(end, NAME),
    (table, end) => table.connectUnixAbstract(end, NAME),
  ],
  [
    "a pathname",
    NetDomain.UNIX,
    (table, end) => {
      expect(table.namespace.reservePathListener()).toBe(true)
      return table.bindUnixPath(end, KEY, "/socket")
    },
    (table, end) => table.connectUnixPath(end, KEY, "/socket"),
  ],
]

const namedTransports = transports.map((transport) => [transport[0], transport] as const)

/** Listen for every transport with `accept` as the page's own code. */
function listenRaw(namespace: NetNamespace, accept: (server: LoopbackSocket) => void): void {
  const listener = { owner: KEY, handle: 1 }
  namespace.listen(PORT, {
    ...listener,
    local: { ...LOCAL, port: PORT },
    accept: (_peer, _local, server) => accept(server),
  })
  namespace.commitListener(namespace.address(PORT)!)
  expect(namespace.listenAbstract(NAME, { ...listener, pending: () => 0, accept })).toBe(0)
  expect(namespace.reservePathListener()).toBe(true)
  expect(namespace.listenPath(KEY, { ...listener, pending: () => 0, accept })).toBe(0)
}

function listening(table: KernelSocketTable, transport: Transport, backlog: number) {
  const [, domain, bind] = transport
  const listener = socket(table, domain)
  expect(bind(table, listener)).toBe(0)
  expect(table.listen(listener, backlog)).toBe(0)
  return listener
}

/** `from` is connected without an error, and a byte it sends is all that `to` has to read. */
function expectByte(from: KernelSocketEndpoint, to: KernelSocketEndpoint): void {
  expect(from.takeSoError()).toBe(0)
  expect(from.writeBytes(new Uint8Array([7]))).toEqual({ kind: SocketCallResult.Sent, count: 1 })
  expect(Array.from(to.consumeBytes(8))).toEqual([7])
}

/** Every error in `thrown`, which is one of them or holds several. */
function thrownErrors(thrown: unknown): unknown[] {
  return thrown instanceof AggregateError ? thrown.errors.flatMap(thrownErrors) : [thrown]
}

/** How many more connected pairs `namespace` has room for: TCP's, and Unix sockets' own cap. */
function room(namespace: NetNamespace) {
  const opened: LoopbackSocket[] = []
  const fill = (open: () => readonly LoopbackSocket[] | number) => {
    let count = 0
    for (let pair = open(); typeof pair !== "number"; pair = open()) {
      opened.push(...pair)
      count++
    }
    for (const end of opened.splice(0)) end.close()
    return count
  }
  const port = PORT + 1
  let server: LoopbackSocket
  const accept = (_peer: unknown, _local: unknown, end: LoopbackSocket) => {
    server = end
  }
  const local = { ...LOCAL, port }
  namespace.listen(port, { owner: LOCAL, handle: 2, local, accept })
  namespace.commitListener(namespace.address(port)!)
  const tcp = fill(() => {
    const connected = namespace.connect(port, silent)
    return typeof connected === "number" ? connected : [connected.socket, server]
  })
  namespace.unlisten(LOCAL, 2)
  return { tcp, unix: fill(() => namespace.createPair(silent, silent)) }
}

interface HelperOptions {
  readonly fetch?: () => Promise<Response>
  readonly hooks?: NetHelperHooks
  readonly paths?: HelperPaths
}

function helperIn(namespace: NetNamespace, options: HelperOptions = {}) {
  const ring = createRing()
  const fetch = options.fetch ?? (() => Promise.reject(new Error("no fetch")))
  const { hooks, paths } = options
  const helper = new NetHelper(ring, fetch, hooks, namespace, undefined, undefined, paths)
  return { helper, reader: new RingReader(ring) }
}

test("a guest's fetch acknowledgements free only the bytes it was sent", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const total = FETCH_WINDOW * 3
    const { helper, reader } = helperIn(namespace, {
      fetch: async () => new Response(new Uint8Array(total)),
    })
    own(() => helper.dispose())
    const request = { method: "GET", url: "https://example.test/", headers: [], body: null }
    helper.handle({ type: FETCH, id: 1, redirect: "follow", ...request })
    let received = 0
    let ended = false
    const read = () => {
      let bytes = 0
      for (const { kind, payload } of reader.drain()) {
        if (kind === Kind.Data) bytes += payload.length
        ended ||= kind === Kind.End
      }
      received += bytes
      return bytes
    }
    const ack = (bytes: number) => helper.handle({ type: "ack", id: 1, bytes })
    const forged = [Number.NaN, Infinity, -Infinity, -1, 0.5, 2 ** 53, total]
    // Forged counts, and time in which a pump that believed them would send the rest.
    for (let turn = 0; turn < 100; turn++) {
      read()
      ack(forged[turn % forged.length]!)
      await Bun.sleep(1)
    }
    expect(received).toBeGreaterThanOrEqual(FETCH_WINDOW)
    expect(received).toBeLessThan(FETCH_WINDOW + MAX_RECORD)
    // Honest ones still get the rest.
    ack(received)
    while (!ended) {
      ack(read())
      await Bun.sleep(0)
    }
    expect(received).toBe(total)
  }))

test("a guest cannot acknowledge a fetch record that still waits for room in its ring", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    let left = (FETCH_WINDOW * 2) / MAX_RECORD
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        controller.enqueue(new Uint8Array(MAX_RECORD))
        if (--left === 0) controller.close()
      },
    })
    const ring = createRing()
    const fetch = async () => new Response(body)
    const helper = new NetHelper(ring, fetch, undefined, namespace)
    own(() => helper.dispose())
    // Leaves room for the response's head and not for a whole record of its body.
    const filler = new RingWriter(ring)
    const records = CAPACITY / MAX_RECORD - 1
    for (let record = 0; record < records; record++)
      await filler.write(9, Kind.Data, new Uint8Array(MAX_RECORD))
    const request = { method: "GET", url: "https://example.test/", headers: [], body: null }
    helper.handle({ type: FETCH, id: 1, redirect: "follow", ...request })
    // Early acknowledgements, over long enough for the record to be waiting.
    for (let turn = 0; turn < 50; turn++) {
      helper.handle({ type: "ack", id: 1, bytes: MAX_RECORD })
      await Bun.sleep(1)
    }
    const reader = new RingReader(ring)
    const kinds = new Set<number>()
    let received = 0
    // Time in which a pump that believed them would send more than the window.
    for (let turn = 0; turn < 100; turn++) {
      for (const { handle, kind, payload } of reader.drain()) {
        if (handle !== 1) continue
        kinds.add(kind)
        if (kind === Kind.Data) received += payload.length
      }
      await Bun.sleep(1)
    }
    expect(kinds.has(Kind.Error)).toBe(false)
    expect(received).toBe(FETCH_WINDOW)
  }))

test("a reader on the helper's own thread may acknowledge a fetch record as soon as it sees it", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    let left = FETCH_WINDOW / MAX_RECORD + 1
    const total = left * MAX_RECORD
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        controller.enqueue(new Uint8Array(MAX_RECORD))
        if (--left === 0) controller.close()
      },
    })
    const { helper, reader } = helperIn(namespace, { fetch: async () => new Response(body) })
    own(() => helper.dispose())
    const request = { method: "GET", url: "https://example.test/", headers: [], body: null }
    helper.handle({ type: FETCH, id: 1, redirect: "follow", ...request })
    let ended = false
    const read = () => {
      let bytes = 0
      for (const { kind, payload } of reader.drain()) {
        if (kind === Kind.Data) bytes += payload.length
        ended ||= kind === Kind.End
      }
      return bytes
    }
    // Reads between two microtasks, so the last record is seen before its write has resolved.
    let received = 0
    for (let turn = 0; turn < 100_000 && received < FETCH_WINDOW; turn++) {
      await Promise.resolve()
      received += read()
    }
    expect(received).toBe(FETCH_WINDOW)
    helper.handle({ type: "ack", id: 1, bytes: received })
    for (let turn = 0; turn < 200 && !ended; turn++) {
      await Bun.sleep(1)
      received += read()
    }
    expect(received).toBe(total)
    expect(ended).toBe(true)
  }))

test.each([
  ["head", true, []],
  ["body", false, [Kind.Head]],
] as const)(
  "a fetch cancelled while its %s waits for room in the ring never sends it",
  (_name, full, sent) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const ring = createRing()
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array(MAX_RECORD)),
      })
      const fetch = async () => new Response(body)
      const helper = new NetHelper(ring, fetch, undefined, namespace)
      own(() => helper.dispose())
      // Leaves room for the response's head and not for a whole record of its body.
      const filler = new RingWriter(ring)
      const records = CAPACITY / MAX_RECORD - 1
      for (let record = 0; record < records; record++)
        await filler.write(9, Kind.Data, new Uint8Array(MAX_RECORD))
      // A record adds 12 bytes to its payload; this one leaves no room at all.
      const rest = CAPACITY - records * (MAX_RECORD + 12) - 12
      if (full) await filler.write(9, Kind.Data, new Uint8Array(rest))
      const reader = new RingReader(ring)
      const request = { method: "GET", url: "https://example.test/", headers: [], body: null }
      helper.handle({ type: FETCH, id: 1, redirect: "follow", ...request })
      await Bun.sleep(20)
      helper.handle({ type: "close", id: 1 })
      const kinds: number[] = []
      for (let turn = 0; turn < 50; turn++) {
        for (const { handle, kind } of reader.drain()) if (handle === 1) kinds.push(kind)
        await Bun.sleep(1)
      }
      expect(kinds).toEqual(sent.slice())
    }),
)

test("a preview that reads what its server sent during the connect gives the room back", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const { helper } = helperIn(namespace)
    own(() => helper.dispose())
    let server: LoopbackSocket
    listenRaw(namespace, (end) => {
      server = end
      end.write(new Uint8Array(SOCKET_RECEIVE_WINDOW))
    })
    let received = 0
    const connection = helper.connect(PORT, {
      data: (bytes) => {
        received += bytes.length
      },
      end() {},
      error() {},
    })
    expect(connection).not.toBeNull()
    expect(received).toBe(SOCKET_RECEIVE_WINDOW)
    // Nothing is unread, so the server can go on.
    expect(server!.write(new Uint8Array(1))).toBe(1)
    expect(received).toBe(SOCKET_RECEIVE_WINDOW + 1)
  }))

/** Takes `bytes` as a page that posts them to a Worker does, and gives their count. */
function transferred(bytes: Uint8Array): number {
  return structuredClone(bytes, { transfer: [bytes.buffer as ArrayBuffer] }).length
}

test.each([
  ["at once", false],
  ["with a receipt", true],
] as const)("a page that transfers the bytes it takes %s gives their room back", (_name, receipt) =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const { helper } = helperIn(namespace)
    own(() => helper.dispose())
    let server: LoopbackSocket
    listenRaw(namespace, (end) => {
      server = end
    })
    let received = 0
    const connection = helper.connect(PORT, {
      data: (bytes) => {
        received += transferred(bytes)
        return receipt ? Promise.resolve() : undefined
      },
      end() {},
      error() {},
    })
    expect(connection).not.toBeNull()
    const window = new Uint8Array(SOCKET_RECEIVE_WINDOW)
    for (let sent = 0; sent < 3; sent++) {
      expect(server!.write(window)).toBe(window.length)
      await Bun.sleep(0)
    }
    expect(received).toBe(3 * window.length)
  }),
)

test("a guest's write counts its bytes also when the page transfers them", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const { helper, reader } = helperIn(namespace)
    own(() => helper.dispose())
    helper.handle({ type: "listen", id: 1, port: PORT, host: "localhost" })
    let received = 0
    const sink = {
      data: (bytes: Uint8Array) => {
        received += transferred(bytes)
      },
      end() {},
      error() {},
    }
    expect(helper.connect(PORT, sink)).not.toBeNull()
    const id = await announcedConnection(reader)
    const cells = new Int32Array(new SharedArrayBuffer(12))
    const reply = cells.buffer as SharedArrayBuffer
    helper.handle({ type: "tcp-write", id, data: new Uint8Array(3), reply })
    expect(cells[1]).toBe(3)
    expect(received).toBe(3)
  }))

/** The id of the next page connection that `reader` hears of. */
async function announcedConnection(reader: RingReader): Promise<number> {
  for (;;) {
    const announced = reader.drain().find(({ kind }) => kind === Kind.Conn)
    if (announced) return JSON.parse(new TextDecoder().decode(announced.payload)).conn as number
    await Bun.sleep(0)
  }
}

test("a guest's write that is not bytes never reaches the page's connection", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const { helper, reader } = helperIn(namespace)
    own(() => helper.dispose())
    helper.handle({ type: "listen", id: 1, port: PORT, host: "localhost" })
    const received: unknown[] = []
    const connection = helper.connect(PORT, {
      data: (bytes) => {
        received.push(bytes)
      },
      end() {},
      error() {},
    })
    expect(connection).not.toBeNull()
    const id = await announcedConnection(reader)
    const cells = new Int32Array(new SharedArrayBuffer(12))
    const reply = cells.buffer as SharedArrayBuffer
    const tcpWrite = (data: unknown) => {
      helper.handle({ type: "tcp-write", id: 2, data: data as never, reply })
      return cells[1]
    }
    const sent: number[] = []
    const local = { ...LOCAL, port: PORT + 1 }
    namespace.listen(PORT + 1, {
      owner: LOCAL,
      handle: 1,
      local,
      accept: (_peer, _local, server) =>
        server.receive({ ...silent, data: (bytes) => sent.push(...bytes) }),
    })
    namespace.commitListener(namespace.address(PORT + 1)!)
    helper.handle({ type: "tcp-connect", id: 2, host: LOCAL.address, port: PORT + 1, reply })
    expect(cells[1]).toBe(OK)

    const fakes = [
      "text",
      undefined,
      { length: 4 },
      new Uint32Array(1),
      new ArrayBuffer(4),
      Object.create(Uint8Array.prototype),
      new Proxy(new Uint8Array(1), {}),
      { [Symbol.toStringTag]: "Uint8Array", buffer: new ArrayBuffer(1), byteLength: 1 },
    ]
    for (const data of fakes) {
      helper.handle({ type: "write", id, data: data as never })
      expect(tcpWrite(data)).toBe(TCP_INVALID)
    }
    expect(received).toEqual([])
    // Bytes made in another realm, such as a frame's, are bytes.
    const foreign = runInNewContext("new Uint8Array([3, 4])") as Uint8Array
    expect(foreign instanceof Uint8Array).toBe(false)
    const written = [new Uint8Array([1, 2]), foreign]
    for (const data of written) {
      helper.handle({ type: "write", id, data })
      expect(tcpWrite(data)).toBe(2)
    }
    expect(received).toEqual(written)
    expect(sent).toEqual([1, 2, 3, 4])
  }))

const closers = [
  ["the socket table is disposed", (table: KernelSocketTable) => table.dispose()],
  [
    "the connecting socket is closed",
    (table: KernelSocketTable, id: number) => table.onLastFdClosed(id),
  ],
] as const

test.each(closers)("a connect fails with EBADF when %s in the listener's accept", (_name, close) =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    let accepted: LoopbackSocket | undefined
    let resets: boolean[] = []
    let onAccept = () => {}
    const accept = (server: LoopbackSocket) => {
      accepted = server
      server.receive({ ...silent, peerClosed: (reset) => resets.push(reset) })
      onAccept()
    }
    listenRaw(namespace, accept)

    for (const [, domain, , connect] of transports) {
      const table = new KernelSocketTable(namespace)
      own(() => table.dispose())
      const end = socket(table, domain)
      resets = []
      onAccept = () => close(table, end.id)
      expect(connect(table, end)).toEqual({ kind: SocketCallResult.Error, errno: EBADF })
      // Nobody holds the connecting end, so the listener's end sees it reset.
      expect(resets).toEqual([true])
      expect(accepted!.write(new Uint8Array(1))).toBe(TCP_PIPE)
    }
  }),
)

test("a closing socket tells every wait on a listener, also after one throws", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    const listener = socket(table, NetDomain.UNIX)
    expect(table.bindUnixAbstract(listener, NAME)).toBe(0)
    expect(table.listen(listener, 1)).toBe(0)
    const waiting = socket(table, NetDomain.UNIX)
    const path = namespace.getAbstractListener(NAME)!
    const outcomes: BacklogOutcome[] = []
    waiting.parkOnBacklogListener(path, fail("wake"))
    waiting.parkOnBacklogListener(path, (outcome) => outcomes.push(outcome))
    expect(listener.backlogWaiterCount()).toBe(2)
    expect(() => table.onLastRef(waiting.id)).toThrow("wake")
    expect(outcomes).toEqual([BacklogOutcome.Ebadf])
    expect(listener.backlogWaiterCount()).toBe(0)
  }))

test.each(namedTransports)(
  "%s listener's observer that throws is reported, and its client stays connected",
  (_name, transport) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const reported: unknown[] = []
      const table = new KernelSocketTable(namespace, (error) => reported.push(error))
      own(() => table.dispose())
      const [, domain, , connect] = transport
      const listener = listening(table, transport, 1)
      const connected = () => {
        const client = socket(table, domain)
        expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
        return client
      }
      const error = new Error("observer")
      const stop = listener.onStateChange(() => {
        throw error
      })
      const first = connected()
      stop()
      // From a microtask, so that nothing the reporter does can reach the connect.
      expect(reported).toEqual([])
      await Promise.resolve()
      expect(reported).toEqual([error])
      expect(listener.pendingCount()).toBe(1)
      expectByte(first, listener.claimNextAccept(1)!)
      expect(listener.commitClaimedAccept(1)).toBe(true)

      // An accept that took the connection before the throw may still give it back.
      const stopClaiming = listener.onStateChange(() => {
        listener.claimNextAccept(2)
        throw error
      })
      const second = connected()
      stopClaiming()
      await Promise.resolve()
      expect(reported).toEqual([error, error])
      expect(listener.releaseClaimedAccept(2)).toBe(true)
      expectByte(second, listener.claimNextAccept(3)!)
      expect(listener.commitClaimedAccept(3)).toBe(true)
      expect(listener.pendingCount()).toBe(0)
    }),
)

const lastWords = [
  ["throws", () => {}],
  ["writes, closes its end and throws", (server: LoopbackSocket) => server.close()],
  ["writes, resets its end and throws", (server: LoopbackSocket) => server.close(true)],
] as const

test.each(lastWords)("a socket can connect again after a listener's accept %s", (_name, close) =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    let onAccept = (_server: LoopbackSocket) => {}
    listenRaw(namespace, (server) => onAccept(server))
    for (const [, domain, , connect] of transports) {
      const client = socket(table, domain)
      onAccept = (server) => {
        server.write(new Uint8Array([1]))
        close(server)
        throw new Error("accept")
      }
      expect(() => connect(table, client)).toThrow("accept")
      const received: number[] = []
      onAccept = (server) => {
        server.receive({ ...silent, data: (bytes) => received.push(...bytes) })
        server.write(new Uint8Array([2]))
      }
      expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
      expect(client.takeSoError()).toBe(0)
      expect(client.writeBytes(new Uint8Array([3]))).toMatchObject({ count: 1 })
      expect(received).toEqual([3])
      expect(Array.from(client.consumeBytes(8))).toEqual([2])
    }
  }),
)

const openings = [
  ["nothing arrived early", { early: false, waits: false }],
  ["a byte arrived early", { early: true, waits: false }],
  ["the socket waits on a listener", { early: false, waits: true }],
] as const

test.each(openings)(
  "a connect whose own observer throws stays connected when %s",
  (_name, opening) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const reported: unknown[] = []
      const table = new KernelSocketTable(namespace, (error) => reported.push(error))
      own(() => table.dispose())
      const received: number[] = []
      let server: LoopbackSocket | undefined
      listenRaw(namespace, (end) => {
        server = end
        end.receive({ ...silent, data: (bytes) => received.push(...bytes) })
        if (opening.early) end.write(new Uint8Array([1]))
      })
      const other = "\0other"
      const waitedOn = socket(table, NetDomain.UNIX)
      expect(table.bindUnixAbstract(waitedOn, other)).toBe(0)
      expect(table.listen(waitedOn, 1)).toBe(0)
      for (const [, domain, , connect] of transports) {
        const client = socket(table, domain)
        const outcomes: BacklogOutcome[] = []
        const wake = (outcome: BacklogOutcome) => outcomes.push(outcome)
        if (opening.waits) client.parkOnBacklogListener(namespace.getAbstractListener(other)!, wake)
        const error = new Error("observer")
        let told = 0
        const stops = [
          client.onStateChange(() => {
            throw error
          }),
          client.onStateChange(() => told++),
        ]
        let thrown: unknown
        try {
          connect(table, client)
        } catch (caught) {
          thrown = caught
        }
        for (const stop of stops) stop()
        // The caller of connect gets the error, and the later observer was still told.
        expect(thrownErrors(thrown)).toEqual(opening.early ? [error, error] : [error])
        expect(told).toBe(opening.early ? 2 : 1)
        await Promise.resolve()
        expect(reported).toEqual([])
        expect(outcomes).toEqual(opening.waits ? [BacklogOutcome.Space] : [])

        expect(client.state).toBe(SocketState.Connected)
        expect(client.takeSoError()).toBe(0)
        expect(client.writeBytes(new Uint8Array([3]))).toMatchObject({ count: 1 })
        expect(received.splice(0)).toEqual([3])
        expect(server!.write(new Uint8Array([2]))).toBe(1)
        expect(Array.from(client.consumeBytes(8))).toEqual(opening.early ? [1, 2] : [2])
      }
    }),
)

test("a client reads what a listener sent and ended inside its accept", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    listenRaw(namespace, (server) => {
      server.write(new Uint8Array([1]))
      server.write(new Uint8Array([2]))
      server.close()
    })
    for (const [, domain, , connect] of transports) {
      const client = socket(table, domain)
      expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
      expect(client.takeSoError()).toBe(0)
      expect(Array.from(client.consumeBytes(8))).toEqual([1, 2])
      expect(client.readiness()).toMatchObject({ readable: true, rdhup: true, error: false })
    }
  }))

test.each(namedTransports)(
  "%s socket that connects again inside its own connect gets EALREADY",
  (_name, transport) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const before = room(namespace)
      const table = new KernelSocketTable(namespace)
      const [, domain, , connect] = transport
      const listener = listening(table, transport, 1)
      let client = socket(table, domain)
      let result = connect(table, client)
      for (; result.kind === SocketState.Connected; result = connect(table, client))
        client = socket(table, domain)
      // A full backlog refuses the socket, and leaves it free to try again.
      expect(connect(table, client)).toEqual(result)
      for (let claim = 1; listener.claimNextAccept(claim); claim++)
        listener.commitClaimedAccept(claim)
      const inner: ConnectResult[] = []
      const stop = listener.onStateChange(() => {
        stop()
        inner.push(connect(table, client))
        // Only an outbound attempt can be given up. This socket has none.
        client.abortPendingConnect()
        inner.push(connect(table, client))
      })
      expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
      const already = { kind: SocketCallResult.Error, errno: EALREADY }
      expect(inner).toEqual([already, already])
      expect(listener.pendingCount()).toBe(1)
      expectByte(client, listener.claimNextAccept(1)!)
      table.dispose()
      expect(room(namespace)).toEqual(before)
    }),
)

test.each(namedTransports)(
  "%s socket cannot be bound or listen inside its own connect",
  (_name, transport) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const before = room(namespace)
      const table = new KernelSocketTable(namespace)
      const [, domain, , connect] = transport
      const listener = listening(table, transport, 1)
      const client = socket(table, domain)
      const free = { ...TCP_ADDRESS, port: 0 }
      const refused: number[] = []
      const stop = listener.onStateChange(() => {
        stop()
        if (domain === NetDomain.UNIX) {
          refused.push(table.bindUnixAbstract(client, "\0client"))
          expect(namespace.reservePathListener()).toBe(true)
          refused.push(table.bindUnixPath(client, { ...KEY, ino: 2 }, "/client"))
        } else refused.push(table.bindTcp(client, free))
        refused.push(table.listen(client, 1))
      })
      expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
      expect(refused).toEqual(refused.map(() => EINVAL))
      expect(refused.length).toBeGreaterThan(1)
      expectByte(client, listener.claimNextAccept(1)!)
      // It still has no listener of its own: closing the table gives everything back.
      table.dispose()
      expect(namespace.getAbstractListener("\0client")).toBeUndefined()
      expect(room(namespace)).toEqual(before)
    }),
)

test("a connect that a listener's accept fails leaves the socket's epoll slot right", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    let onAccept = () => {}
    listenRaw(namespace, () => onAccept())
    for (const [, domain, , connect] of transports) {
      const client = socket(table, domain)
      const words = new Int32Array(new SharedArrayBuffer(4096))
      onAccept = () => {
        client.attachEpollSlot(1, words, () => {})
        throw new Error("accept")
      }
      expect(() => connect(table, client)).toThrow("accept")
      const mask = socketPollState(client.readiness())
      expect(mask).not.toBe(0)
      expect(readSocketEpollSlot(words, 1).mask).toBe(mask)
    }
  }))

test("a client that closes with bytes its listener sent early unread resets the listener's end", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    let events: string[] = []
    listenRaw(namespace, (server) => {
      server.receive({
        data() {},
        end: () => events.push("end"),
        peerClosed: (reset) => events.push(reset ? "reset" : "closed"),
      })
      expect(server.write(new Uint8Array([1]))).toBe(1)
      expect(server.write(new Uint8Array([2]))).toBe(1)
    })
    for (const [, domain, , connect] of transports) {
      events = []
      const client = socket(table, domain)
      const read: number[] = []
      const stop = client.onStateChange(() => {
        stop()
        read.push(...client.consumeBytes(1))
        table.onLastFdClosed(client.id)
      })
      expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
      expect(read).toEqual([1])
      expect(events).toEqual(["reset"])
    }
  }))

const farewells = [
  ["closed", (server: LoopbackSocket) => server.close(), ["1", "2", "end", "closed"]],
  ["reset", (server: LoopbackSocket) => server.close(true), ["1", "2", "reset"]],
  ["half-closed", (server: LoopbackSocket) => server.shutdown(), ["1", "2", "end"]],
] as const

test.each(farewells)(
  "a reader attached after its peer %s gets it all, whatever throws",
  (_name, leave, expected) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      listenRaw(namespace, (server) => {
        server.write(new Uint8Array([1]))
        server.write(new Uint8Array([2]))
        leave(server)
      })
      for (const throws of [false, true]) {
        const connected = namespace.connect(PORT, undefined)
        if (typeof connected === "number") throw new Error(`connect: ${connected}`)
        const events: string[] = []
        const got = (event: string) => {
          events.push(event)
          if (throws) throw new Error(event)
        }
        const sink: SocketSink = {
          data: (bytes) => got(bytes.join()),
          end: () => got("end"),
          peerClosed: (reset) => got(reset ? "reset" : "closed"),
        }
        let thrown: readonly unknown[] = []
        try {
          connected.socket.receive(sink)
        } catch (error) {
          thrown = thrownErrors(error)
        }
        expect(events).toEqual(Array.from(expected))
        expect(thrown.map((error) => (error as Error).message)).toEqual(throws ? events : [])
        connected.socket.close()
      }
    }),
)

const rawConnects = [
  [
    "TCP",
    (namespace: NetNamespace, sink?: SocketSink) => {
      const connected = namespace.connect(PORT, sink)
      return typeof connected === "number" ? connected : connected.socket
    },
    (from: LoopbackSocket, bytes: Uint8Array) => from.writeTcp(bytes),
  ],
  [
    "abstract",
    (namespace: NetNamespace, sink?: SocketSink) => namespace.connectAbstract(NAME, sink),
    (from: LoopbackSocket, bytes: Uint8Array) => from.write(bytes),
  ],
  [
    "pathname",
    (namespace: NetNamespace, sink?: SocketSink) => namespace.connectPath(KEY, sink),
    (from: LoopbackSocket, bytes: Uint8Array) => from.write(bytes),
  ],
] as const

/** Records what a reader is told, and runs `got` as each event arrives. */
function recorder(got: (event: string) => void = () => {}) {
  const events: string[] = []
  const tell = (event: string) => {
    events.push(event)
    got(event)
  }
  const sink: SocketSink = {
    data: (bytes) => tell(bytes.length > 8 ? `${bytes.length} bytes` : bytes.join()),
    end: () => tell("end"),
    peerClosed: (reset) => tell(reset ? "reset" : "closed"),
  }
  return { events, sink }
}

/** Three writes that a reader attached later gets as three chunks. */
function writeThree(server: LoopbackSocket): void {
  server.write(new Uint8Array([1]))
  server.write(new Uint8Array([2]))
  server.write(new Uint8Array(1 << 16))
}

test("a reply to early bytes draws its reset after the bytes behind them and the end", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    listenRaw(namespace, (server) => {
      server.write(new Uint8Array([1]))
      server.write(new Uint8Array([2]))
      server.close()
    })
    const client = socket(table, NetDomain.INET4)
    const seen: unknown[] = []
    client.onStateChange(() => {
      const bytes = client.consumeBytes(8)
      if (bytes.length > 0) seen.push(bytes.join())
      const error = client.takeSoError()
      if (error !== 0) seen.push(client.readiness().rdhup, error)
      if (bytes[0] === 1) seen.push(client.writeBytes(new Uint8Array([9])))
    })
    expect(table.connectTcp(client, TCP_ADDRESS)).toEqual({ kind: SocketState.Connected })
    expect(seen).toEqual(["1", { kind: SocketCallResult.Sent, count: 1 }, "2", true, EPIPE])
    const late = client.writeBytes(new Uint8Array([9]))
    expect(late).toEqual({ kind: SocketCallResult.Error, errno: EPIPE })
  }))

const lateWrites = [
  ["closed", (server: LoopbackSocket) => server.close(), [1, TCP_PIPE], ["end", "reset"]],
  ["reset", (server: LoopbackSocket) => server.close(true), [TCP_RESET, TCP_RESET], ["reset"]],
  [
    "half-closed and then reset",
    (server: LoopbackSocket) => {
      server.shutdown()
      server.close(true)
    },
    [TCP_PIPE, TCP_PIPE],
    ["end", "reset"],
  ],
] as const

test.each(lateWrites)(
  "writes to a peer that %s fail as on Linux before the reader hears of it, and lose it no bytes",
  (_name, leave, statuses, ending) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      listenRaw(namespace, (server) => {
        writeThree(server)
        leave(server)
      })
      const connected = namespace.connect(PORT, undefined)
      if (typeof connected === "number") throw new Error(`connect: ${connected}`)
      const { socket: client } = connected
      const writes: number[] = []
      const reader = recorder((event) => {
        if (event !== "1") return
        while (writes.length < statuses.length)
          writes.push(client.writeTcp(new Uint8Array(1 << 16)))
      })
      client.receive(reader.sink)
      // One write that draws a reset takes all of its bytes.
      expect(writes).toEqual(statuses.map((status) => (status > 0 ? 1 << 16 : status)))
      expect(reader.events).toEqual(["1", "2", "65536 bytes"].concat(ending))
    }),
)

/** Reads at every change, as a program woken by it does: each byte, then once the end or hangup. */
function readAtOnce(end: KernelSocketEndpoint, onByte: (byte: number) => void): unknown[] {
  const seen: unknown[] = []
  end.onStateChange(() => {
    for (const byte of end.consumeBytes(8)) {
      seen.push(byte)
      onByte(byte)
    }
    const { hangup, rdhup } = end.readiness()
    if ((hangup || rdhup) && !seen.includes("end")) seen.push("end")
  })
  return seen
}

/** What a send gives: a bare one, or as the socket router makes it, a pending error first. */
function sending(end: KernelSocketEndpoint, routed: boolean): number {
  const pending = routed ? end.takeSendError() : 0
  if (pending !== 0) return -pending
  const sent = end.writeBytes(new Uint8Array([9]))
  if (sent.kind === SocketCallResult.Again) throw new Error("no room")
  return sent.kind === SocketCallResult.Error ? -sent.errno : sent.count
}

/** A client endpoint of `table` whose peer is the raw end that `accept` gets. */
function rawPeer(
  own: (close: () => void) => void,
  namespace: NetNamespace,
  accept: (server: LoopbackSocket) => void,
) {
  own(() => namespace.dispose())
  const table = new KernelSocketTable(namespace)
  own(() => table.dispose())
  listenRaw(namespace, accept)
  const client = socket(table, NetDomain.INET4)
  const connect = () =>
    expect(table.connectTcp(client, TCP_ADDRESS)).toEqual({ kind: SocketState.Connected })
  return { client, connect }
}

const failedSends = [
  ["queued bytes and a clean close", true, false, true, [1, -EPIPE]],
  ["queued bytes and a reset", true, true, true, [-ECONNRESET, -EPIPE]],
  ["a clean close", false, false, true, [1, -EPIPE]],
  ["a reset", false, true, true, [-ECONNRESET, -EPIPE]],
  ["a clean close, with no look at SO_ERROR first", false, false, false, [1, -EPIPE]],
  ["a reset, with no look at SO_ERROR first", false, true, false, [-ECONNRESET, -EPIPE]],
] as const

test.each(failedSends)(
  "sends that fail after %s report it once and leave the bytes before the end",
  (_name, queued, reset, routed, results) =>
    scope(async (own) => {
      let server: LoopbackSocket
      const leave = () => {
        server.write(new Uint8Array([2]))
        server.close(reset)
      }
      const { client, connect } = rawPeer(own, await NetNamespace.create(), (end) => {
        server = end
        if (!queued) return
        end.write(new Uint8Array([1]))
        leave()
      })
      const sent: number[] = []
      const seen = readAtOnce(client, (byte) => {
        if (byte !== 1) return
        if (!queued) leave()
        sent.push(sending(client, routed), sending(client, routed))
      })
      connect()
      if (!queued) server!.write(new Uint8Array([1]))
      expect(sent).toEqual(results.slice())
      expect(seen).toEqual([1, 2, "end"])
      expect(client.takeSoError()).toBe(0)
      expect(client.peerEnded).toBe(!reset)
      expect(sending(client, true)).toBe(-EPIPE)
    }),
)

test("a socket that shut its writes still reports a reset its reader has yet to hear of, once", () =>
  scope(async (own) => {
    let server: LoopbackSocket
    const { client, connect } = rawPeer(own, await NetNamespace.create(), (end) => {
      server = end
    })
    const sent: number[] = []
    const seen = readAtOnce(client, (byte) => {
      if (byte !== 1) return
      server.write(new Uint8Array([2]))
      expect(client.shutdown(NetShutdownHow.WR)).toBe(0)
      server.close(true)
      expect(client.peekSendError()).toBe(ECONNRESET)
      sent.push(sending(client, true), sending(client, true))
    })
    connect()
    server!.write(new Uint8Array([1]))
    expect(sent).toEqual([-ECONNRESET, -EPIPE])
    expect(seen).toEqual([1, 2, "end"])
    expect(client.takeSoError()).toBe(0)
  }))

test("a send whose bytes shut the socket's own writes fails, and receives go on", () =>
  scope(async (own) => {
    let server: LoopbackSocket
    const { client, connect } = rawPeer(own, await NetNamespace.create(), (end) => {
      server = end
    })
    const seen = readAtOnce(client, () => {})
    connect()
    class Shutting extends Uint8Array {
      override get byteLength() {
        client.shutdown(NetShutdownHow.WR)
        return super.byteLength
      }
    }
    const sent = client.writeBytes(new Shutting([9]))
    expect(sent).toEqual({ kind: SocketCallResult.Error, errno: EPIPE })
    expect(client.readiness()).toMatchObject({ readable: false, hangup: false, rdhup: false })
    expect(server!.write(new Uint8Array([7]))).toBe(1)
    expect(seen).toEqual([7])
    expect(client.takeSoError()).toBe(0)
  }))

test("readers that answer each other and throw keep only the first errors", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const ends: LoopbackSocket[] = []
    let calls = 0
    const answer = (at: number): SocketSink => ({
      ...silent,
      data: (bytes) => {
        ends[at]!.consumed(bytes.length)
        if (++calls < 1000) ends[at]!.write(bytes)
        throw new Error(String(calls))
      },
    })
    ends.push(...(namespace.createPair(answer(0), answer(1)) as readonly LoopbackSocket[]))
    let thrown: unknown
    try {
      ends[0]!.write(new Uint8Array([1]))
    } catch (error) {
      thrown = error
    }
    expect(calls).toBe(1000)
    expect(thrown).toBeInstanceOf(AggregateError)
    const { errors, message } = thrown as AggregateError
    expect(errors).toHaveLength(16)
    expect(message).toContain("and 484 more errors")
  }))

test.each(rawConnects)(
  "a %s reader hears of a close made while it reads after every byte, also when it throws",
  (_name, connect) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      let server: LoopbackSocket
      listenRaw(namespace, (end) => {
        server = end
        writeThree(end)
      })
      for (const reset of [false, true]) {
        const reader = recorder((event) => {
          if (event === "1") server.close(reset)
          if (event === "2") throw new Error("reader")
        })
        expect(() => connect(namespace, reader.sink)).toThrow("reader")
        const ending = reset ? ["reset"] : ["end", "closed"]
        expect(reader.events).toEqual(["1", "2", "65536 bytes"].concat(ending))
      }
    }),
)

test.each(rawConnects)(
  "a %s reader that closes its own socket while it reads hears no more",
  (_name, connect) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const far = recorder()
      listenRaw(namespace, (server) => {
        server.receive(far.sink)
        writeThree(server)
      })
      const client = connect(namespace)
      if (typeof client === "number") throw new Error(`connect: ${client}`)
      const reader = recorder(() => client.close())
      client.receive(reader.sink)
      expect(reader.events).toEqual(["1"])
      // It closed with bytes that it was never given.
      expect(far.events).toEqual(["reset"])
    }),
)

test.each(rawConnects)(
  "%s readers that answer from inside their callbacks get every byte in order, one call at a time",
  (_name, connect, write) =>
    scope(async (own) => {
      const namespace = await NetNamespace.create()
      own(() => namespace.dispose())
      const all = Array.from({ length: 31 }, (_, at) => at + 1)
      let server: LoopbackSocket
      listenRaw(namespace, (end) => {
        server = end
      })
      for (const serverStarts of [false, true]) {
        const client = connect(namespace)
        if (typeof client === "number") throw new Error(`connect: ${client}`)
        const ends = [client, server!]
        const sent: number[][] = [[], []]
        const heard: number[][] = [[], []]
        const running = [false, false]
        const send = (from: number, byte: number) => {
          sent[from]!.push(byte)
          expect(write(ends[from]!, new Uint8Array([byte]))).toBe(1)
        }
        for (const [at, end] of ends.entries()) {
          end.receive({
            ...silent,
            data: (bytes) => {
              expect(running[at]).toBe(false)
              running[at] = true
              heard[at]!.push(...bytes)
              // Two answers to each byte below 16, so the bytes are 1 to 31.
              const asked = bytes.filter((byte) => byte < 16)
              for (const byte of asked) send(at, 2 * byte)
              for (const byte of asked) send(at, 2 * byte + 1)
              running[at] = false
            },
          })
        }
        send(serverStarts ? 1 : 0, 1)
        expect(heard).toEqual(sent.toReversed())
        expect(heard.flat().toSorted((x, y) => x - y)).toEqual(all)
        client.close()
      }
    }),
)

test("a socket its own observer closes as it connects gives its connection back", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const before = room(namespace)
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    for (const transport of transports) {
      const [, domain, , connect] = transport
      const listener = listening(table, transport, 1)
      const client = socket(table, domain)
      client.onStateChange(() => table.onLastRef(client.id))
      expect(connect(table, client)).toEqual({ kind: SocketState.Connected })
      expect(client.fdsClosed).toBe(true)
      // The connection was made, so the listener still accepts it and sees that its peer left.
      const accepted = listener.claimNextAccept(1)!
      expect(accepted.readiness()).toMatchObject({ readable: true, rdhup: true })
      expect(listener.commitClaimedAccept(1)).toBe(true)
      table.onLastRef(accepted.id)
      table.onLastRef(listener.id)
      expect(table.size).toBe(0)
      expect(room(namespace)).toEqual(before)
    }
  }))

test("a TCP listener reports that it stopped when an unaccepted client throws", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const stopped: number[] = []
    const { helper } = helperIn(namespace, { hooks: { stopped: (port) => stopped.push(port) } })
    own(() => helper.dispose())
    helper.handle({ type: "listen", id: 1, port: PORT, host: "localhost" })
    namespace.connect(PORT, { ...silent, peerClosed: fail("client") })
    expect(() => helper.handle({ type: "close", id: 1 })).toThrow("client")
    expect(stopped).toEqual([PORT])
  }))

test("a path listener unbinds its path when a waiter and an unaccepted client throw", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const bound = new Set<string>()
    const files: SocketScope = {
      bind: async (path) => {
        if (bound.has(path)) return EADDRINUSE
        bound.add(path)
        return { key: KEY, path } as never
      },
      target: async () => KEY,
      unbind: async ({ path }) => (bound.delete(path), 0),
      close: async () => {},
    }
    const paths: HelperPaths = {
      cleanup: new PathCleanup(),
      scope: async () => files,
      retire() {},
    }
    const { helper } = helperIn(namespace, { paths })
    own(() => helper.dispose())
    const cells = new Int32Array(new SharedArrayBuffer(12))
    const reply = cells.buffer as SharedArrayBuffer
    const answered = async () => {
      while (Atomics.load(cells, 0) === 0) await Bun.sleep(0)
      return Array.from(cells.fill(0, 0, 1)).slice(1)
    }
    helper.handle({ type: "unix-listen", id: 1, path: "/socket", unlinkOnClose: true, reply })
    expect(await answered()).toEqual([OK, 0])
    expect(Array.from(bound)).toEqual(["/socket"])
    let reset = false
    const closed = () => {
      reset = true
      throw new Error("client")
    }
    namespace.connectPath(KEY, { ...silent, peerClosed: closed })
    namespace.getPathListener(KEY)!.waitForBacklogSpace!(fail("waiter"))
    helper.handle({ type: "unix-close", id: 1, reply })
    await answered()
    expect(reset).toBe(true)
    expect(Array.from(bound)).toEqual([])
  }))

test("an abstract listener resets its unaccepted clients when a waiter throws", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const { helper } = helperIn(namespace)
    own(() => helper.dispose())
    const reply = new SharedArrayBuffer(12)
    helper.handle({ type: "unix-listen", id: 1, path: NAME, unlinkOnClose: true, reply })
    const resets: boolean[] = []
    namespace.connectAbstract(NAME, { ...silent, peerClosed: (reset) => resets.push(reset) })
    namespace.getAbstractListener(NAME)!.waitForBacklogSpace!(fail("waiter"))
    helper.handle({ type: "unix-close", id: 1, reply })
    expect(resets).toEqual([true])
  }))

test("closing a path listener leaves a listener that takes its id in unbind alone", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const reply = new SharedArrayBuffer(12)
    const cells = new Int32Array(reply)
    const events: string[] = []
    const client = (name: string): SocketSink => ({
      ...silent,
      peerClosed: () => events.push(`${name} closed`),
    })
    // Gives id 1 to an abstract listener, with a client and a waiter of its own.
    const reuse = () => {
      helper.handle({
        type: "unix-listen",
        id: 1,
        path: NAME,
        unlinkOnClose: true,
        reply: new SharedArrayBuffer(12),
      })
      expect(typeof namespace.connectAbstract(NAME, client("new client"))).toBe("object")
      namespace.getAbstractListener(NAME)!.waitForBacklogSpace!(() => events.push("new waiter"))
    }
    const files: SocketScope = {
      bind: async (path) => ({ key: KEY, path }) as never,
      target: async () => KEY,
      unbind: async () => {
        reuse()
        return 0
      },
      close: async () => {},
    }
    const paths: HelperPaths = {
      cleanup: new PathCleanup(),
      scope: async () => files,
      retire() {},
    }
    const { helper } = helperIn(namespace, { paths })
    own(() => helper.dispose())
    helper.handle({ type: "unix-listen", id: 1, path: "/socket", unlinkOnClose: true, reply })
    while (Atomics.load(cells, 0) === 0) await Bun.sleep(0)
    expect(typeof namespace.connectPath(KEY, client("old client"))).toBe("object")
    namespace.getPathListener(KEY)!.waitForBacklogSpace!(() => events.push("old waiter"))
    helper.handle({ type: "unix-close", id: 1, reply: new SharedArrayBuffer(12) })
    expect(events).toEqual(["old waiter", "old client closed"])
    expect(namespace.getAbstractListener(NAME)!.pending()).toBe(1)
  }))

test("closing an abstract listener leaves a listener that takes its id in a wake alone", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const { helper } = helperIn(namespace)
    own(() => helper.dispose())
    const reply = new SharedArrayBuffer(12)
    const events: string[] = []
    const listen = (path: string) =>
      helper.handle({ type: "unix-listen", id: 1, path, unlinkOnClose: true, reply })
    const connect = (path: string, name: string) => {
      const peerClosed = () => events.push(`${name} closed`)
      expect(typeof namespace.connectAbstract(path, { ...silent, peerClosed })).toBe("object")
    }
    const next = `${NAME} again`
    listen(NAME)
    connect(NAME, "old client")
    namespace.getAbstractListener(NAME)!.waitForBacklogSpace!(() => {
      listen(next)
      connect(next, "new client")
    })
    helper.handle({ type: "unix-close", id: 1, reply })
    expect(events).toEqual(["old client closed"])
    expect(namespace.getAbstractListener(next)!.pending()).toBe(1)
  }))

test("a datagram whose buffer was transferred away is refused, and an empty one is not", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const port = namespace.bindDatagram(LOCAL, 7, {
      sourceFor: (family, from) => ({ address: "127.0.0.1", family, port: from }),
      readable() {},
    })
    if (typeof port === "number") throw new Error(`bind: ${port}`)
    const gone = new Uint8Array(4)
    structuredClone(gone, { transfer: [gone.buffer] })
    const resizable = new ArrayBuffer(8, { maxByteLength: 8 })
    const outside = new Uint8Array(resizable, 4, 4)
    resizable.resize(2)
    for (const bytes of [gone, outside]) {
      expect(() => port.queue({ ...LOCAL, port: 9 }, bytes)).toThrow(TypeError)
      expect(() => port.deliver(IpFamily.V4, 9, bytes)).toThrow(TypeError)
    }
    expect(port.head()).toBeUndefined()
    expect(port.deliver(IpFamily.V4, 9, new Uint8Array(0))).toBe(DatagramDelivery.First)
    expect(port.head()?.length).toBe(0)
  }))
