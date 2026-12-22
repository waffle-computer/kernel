// What network endpoints and helpers owe their peers when a guest sends nonsense, or when page code
// throws or disposes in the middle of a connect, an accept or a close.
import { expect, test } from "bun:test"
import { EADDRINUSE, EBADF } from "../core/control/errno.js"
import { DatagramDelivery } from "../browser/net/datagram-port.js"
import {
  KernelSocketTable,
  NetDomain,
  NetProtocol,
  NetType,
  type KernelSocketEndpoint,
} from "../browser/net/endpoints.js"
import { NetHelper, type NetHelperHooks } from "../browser/net/helper.js"
import type { LoopbackSocket, SocketSink } from "../browser/net/loopback-socket.js"
import { NetNamespace, TCP_PIPE } from "../browser/net/namespace.js"
import { BacklogOutcome, IpFamily, SocketCallResult } from "../browser/net/net-constants.js"
import { FETCH, FETCH_WINDOW, Kind, MAX_RECORD, OK } from "../browser/net/protocol.js"
import { createRing, RingReader } from "../browser/net/ring.js"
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
    let id: number | undefined
    while (id === undefined) {
      const announced = reader.drain().find(({ kind }) => kind === Kind.Conn)
      if (announced) id = JSON.parse(new TextDecoder().decode(announced.payload)).conn as number
      await Bun.sleep(0)
    }
    for (const data of ["text", undefined, { length: 4 }, new Uint32Array(1), new ArrayBuffer(4)])
      helper.handle({ type: "write", id, data: data as never })
    const bytes = new Uint8Array([1, 2])
    helper.handle({ type: "write", id, data: bytes })
    expect(received).toEqual([bytes])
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
    const connects = [
      (table: KernelSocketTable, end: KernelSocketEndpoint) => table.connectTcp(end, TCP_ADDRESS),
      (table: KernelSocketTable, end: KernelSocketEndpoint) => table.connectUnixAbstract(end, NAME),
      (table: KernelSocketTable, end: KernelSocketEndpoint) =>
        table.connectUnixPath(end, KEY, "/socket"),
    ]
    let accepted: LoopbackSocket | undefined
    let resets: boolean[] = []
    let onAccept = () => {}
    const accept = (server: LoopbackSocket) => {
      accepted = server
      server.receive({ ...silent, peerClosed: (reset) => resets.push(reset) })
      onAccept()
    }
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

    for (const [index, connect] of connects.entries()) {
      const table = new KernelSocketTable(namespace)
      own(() => table.dispose())
      const end = socket(table, index === 0 ? NetDomain.INET4 : NetDomain.UNIX)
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

test("a connection whose arrival an observer failed on leaves the backlog", () =>
  scope(async (own) => {
    const namespace = await NetNamespace.create()
    own(() => namespace.dispose())
    const table = new KernelSocketTable(namespace)
    own(() => table.dispose())
    const tcp = socket(table, NetDomain.INET4)
    const unix = socket(table, NetDomain.UNIX)
    expect(table.bindTcp(tcp, TCP_ADDRESS)).toBe(0)
    expect(table.bindUnixAbstract(unix, NAME)).toBe(0)
    const connects = [
      [tcp, (sink: SocketSink) => namespace.connect(PORT, sink)],
      [unix, (sink: SocketSink) => namespace.connectAbstract(NAME, sink)],
    ] as const
    for (const [listener, connect] of connects) {
      expect(table.listen(listener, 1)).toBe(0)
      const size = table.size
      const resets: boolean[] = []
      const outcomes: BacklogOutcome[] = []
      const room = (outcome: BacklogOutcome) => outcomes.push(outcome)
      const stop = listener.onStateChange(() => {
        // A connect that finds the backlog full waits for the room the failure gives back.
        listener.waitForBacklogSpace(room)
        throw new Error("observer")
      })
      const sink = { ...silent, peerClosed: (reset: boolean) => resets.push(reset) }
      expect(() => connect(sink)).toThrow("observer")
      stop()
      expect(resets).toEqual([true])
      expect(outcomes).toEqual([BacklogOutcome.Space])
      expect(listener.pendingCount()).toBe(0)
      expect(listener.readiness().readable).toBe(false)
      expect(table.size).toBe(size)
      expect(typeof connect(silent)).toBe("object")
      expect(listener.pendingCount()).toBe(1)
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
