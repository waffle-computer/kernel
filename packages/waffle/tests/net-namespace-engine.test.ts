// The loopback engine on its own: limits, credit, half-close, failed allocations and disposal.
import { expect, test } from "bun:test"
import { ENETDOWN, ENOBUFS } from "../core/control/errno.js"
import { DatagramDelivery, type DatagramReceiver } from "../browser/net/datagram-port.js"
import type { LoopbackSocket, SocketSink } from "../browser/net/loopback-socket.js"
import {
  BacklogWaitQueue,
  NetNamespace,
  TCP_NO_BUFFERS,
  TCP_PIPE,
  TCP_REFUSED,
  type PathListener,
} from "../browser/net/namespace.js"
import { BacklogOutcome, IpFamily } from "../browser/net/net-constants.js"
import { AGAIN, ERROR } from "../browser/net/protocol.js"
import { ECONNREFUSED } from "../browser/net/unix-status.js"
import { scarceMemory } from "./fixtures/scarce-memory.js"

const WINDOW = 1 << 20
const CHUNK = 65_536
const LOCAL = { address: "127.0.0.1", family: IpFamily.V4 } as const
const KEY = { rootIno: 1, mountKey: 1, ino: 1 }
const silent: SocketSink = { data() {}, end() {} }

const deaf: DatagramReceiver = {
  sourceFor: (family, port) => ({ address: "127.0.0.1", family, port }),
  readable() {},
}

function reader() {
  const chunks: Uint8Array[] = []
  const events: string[] = []
  const sink: SocketSink = {
    data: (bytes) => void chunks.push(bytes),
    end: () => void events.push("end"),
    writable: () => void events.push("writable"),
    peerClosed: (reset) => void events.push(reset ? "reset" : "closed"),
  }
  return { sink, chunks, events, bytes: () => Buffer.concat(chunks) }
}

function listen(ns: NetNamespace, port: number, accept: (socket: LoopbackSocket) => void) {
  const local = { ...LOCAL, port }
  const bound = ns.listen(port, {
    owner: ns,
    handle: port,
    local,
    accept: (_peer, _local, socket) => accept(socket),
  })
  if (bound > 0) ns.commitListener(ns.address(bound)!)
  return bound
}

function dial(ns: NetNamespace, port: number, sink = silent) {
  const connected = ns.connect(port, sink)
  if (typeof connected === "number") throw new Error(`connect: ${connected}`)
  return connected
}

function pathPair(ns: NetNamespace, a = silent, b = silent) {
  const pair = ns.createPair(a, b)
  if (typeof pair === "number") throw new Error(`createPair: ${pair}`)
  return pair
}

/** Write until the stream refuses; returns the bytes it took and why it stopped. */
function fill(socket: LoopbackSocket): { sent: number; stopped: number } {
  const bytes = new Uint8Array(WINDOW)
  for (let sent = 0; ;) {
    const count = socket.write(bytes)
    if (count < 0) return { sent, stopped: count }
    sent += count
  }
}

test("TCP ends and UDP ports share 512 records, and a closed end counts until its peer closes", async () => {
  const ns = await NetNamespace.create()
  try {
    const accepted: LoopbackSocket[] = []
    expect(listen(ns, 8080, (socket) => accepted.push(socket))).toBe(8080)
    // The reserved DNS port holds one record.
    const clients = Array.from({ length: 255 }, () => dial(ns, 8080).socket)
    expect(ns.connect(8080, silent)).toBe(ERROR)
    expect(ns.createPair(silent, silent)).toBe(ENOBUFS)
    const last = ns.bindDatagram(LOCAL, 0, deaf)
    if (typeof last === "number") throw new Error(`bind: ${last}`)
    expect(ns.bindDatagram(LOCAL, 0, deaf)).toBe(ENOBUFS)

    clients[0]!.close()
    expect(ns.connect(8080, silent)).toBe(ERROR)
    accepted[0]!.close()
    // The refused attempts held no port: the next one is the 256th from the first.
    expect(dial(ns, 8080).port).toBe(49_152 + 255)
    expect(ns.connect(8080, silent)).toBe(ERROR)
  } finally {
    ns.dispose()
  }
})

test("refused pairs leave the pathname and abstract sockets' own cap untouched", async () => {
  const ns = await NetNamespace.create()
  try {
    const accepted: LoopbackSocket[] = []
    listen(ns, 8080, (socket) => accepted.push(socket))
    const clients = Array.from({ length: 255 }, () => dial(ns, 8080).socket)
    for (let i = 0; i < 200; i++) expect(ns.createPair(silent, silent)).toBe(ENOBUFS)
    for (const socket of clients.concat(accepted)) socket.close()
    const pairs = Array.from({ length: 128 }, () => pathPair(ns))
    expect(ns.createPair(silent, silent)).toBe(ENOBUFS)
    pairs[0]![0].close()
    expect(ns.createPair(silent, silent)).toBe(ENOBUFS)
    pairs[0]![1].close()
    pathPair(ns)
  } finally {
    ns.dispose()
  }
})

test("1,024 listeners count the DNS port, and closing one frees its port and its place", async () => {
  const ns = await NetNamespace.create()
  try {
    for (let port = 1000; port < 2023; port++) expect(listen(ns, port, () => {})).toBe(port)
    expect(listen(ns, 2023, () => {})).toBe(ERROR)
    pathPair(ns)
    ns.unlisten(ns, 1234)
    expect(listen(ns, 2023, () => {})).toBe(2023)
    expect(ns.connect(1234, silent)).toBe(TCP_REFUSED)
  } finally {
    ns.dispose()
  }
})

test("ephemeral ports wrap past held ones, and closing twice cannot free a newer port", async () => {
  const ns = await NetNamespace.create()
  try {
    listen(ns, 8080, (socket) => socket.close())
    const held = dial(ns, 8080)
    const old = dial(ns, 8080)
    expect([held.port, old.port]).toEqual([49_152, 49_153])
    old.socket.close()
    for (let port = 49_154; port <= 65_535; port++) {
      const client = dial(ns, 8080)
      expect(client.port).toBe(port)
      client.socket.close()
    }
    expect(dial(ns, 8080).port).toBe(49_153)
    old.socket.close()
    expect(listen(ns, 49_153, () => {})).toBeLessThan(0)
    expect(listen(ns, 49_154, () => {})).toBe(49_154)
  } finally {
    ns.dispose()
  }
})

test("credit returns only for a count of bytes the reader has", async () => {
  const ns = await NetNamespace.create()
  try {
    const [writer, peer] = pathPair(ns)
    // Attach late, so the first window waits in the engine.
    const waiting: LoopbackSocket[] = []
    listen(ns, 8080, (socket) => waiting.push(socket))
    const events = reader()
    const client = dial(ns, 8080, events.sink).socket
    const server = waiting[0]!
    expect(fill(client)).toEqual({ sent: WINDOW, stopped: AGAIN })
    // Nothing was delivered yet, so there is nothing to return.
    server.consumed(1)
    expect(client.writableNow()).toBe(false)
    expect(events.events).toEqual([])

    const incoming = reader()
    server.receive(incoming.sink)
    expect(incoming.bytes().byteLength).toBe(WINDOW)
    expect(client.writableNow()).toBe(false)
    for (const count of [
      WINDOW + 1,
      0xffff_ffff,
      -1,
      -WINDOW,
      0.5,
      Number.NaN,
      Infinity,
      -Infinity,
    ])
      server.consumed(count)
    expect(client.writableNow()).toBe(false)
    expect(client.write(new Uint8Array(1))).toBe(AGAIN)
    expect(events.events).toEqual([])
    server.consumed(WINDOW)
    expect(events.events).toEqual(["writable"])
    expect(fill(client).sent).toBe(WINDOW)
    // The other pair kept its own credit throughout.
    expect(fill(writer).sent).toBe(WINDOW)
    peer.consumed(1)
    expect(writer.write(new Uint8Array(9))).toBe(1)
  } finally {
    ns.dispose()
  }
})

test("delivered bytes belong to the reader, and a writer may reuse its buffer", async () => {
  const ns = await NetNamespace.create()
  try {
    const waiting: LoopbackSocket[] = []
    listen(ns, 8080, (socket) => waiting.push(socket))
    const client = dial(ns, 8080).socket
    const bytes = new Uint8Array(100_000).fill(1)
    expect(client.write(bytes)).toBe(100_000)
    bytes.fill(2)
    expect(client.write(bytes.subarray(0, 10))).toBe(10)
    bytes.fill(3)
    const incoming = reader()
    waiting[0]!.receive(incoming.sink)
    const before = incoming.bytes()
    expect(before.byteLength).toBe(100_010)
    expect(before.subarray(0, 100_000).every((byte) => byte === 1)).toBe(true)
    expect(before.subarray(100_000).every((byte) => byte === 2)).toBe(true)
    client.write(bytes)
    expect(incoming.bytes().subarray(0, 100_010).equals(before)).toBe(true)
  } finally {
    ns.dispose()
  }
})

test("a half-closed stream ends one direction after its bytes and keeps the other", async () => {
  const ns = await NetNamespace.create()
  try {
    const left = reader()
    const right = reader()
    const [a, b] = pathPair(ns, left.sink, right.sink)
    a.write(new Uint8Array([1, 2]))
    a.shutdown()
    expect(right.bytes()).toEqual(Buffer.from([1, 2]))
    expect(right.events).toEqual(["end"])
    expect(a.write(new Uint8Array(1))).toBe(TCP_PIPE)
    expect(b.write(new Uint8Array([3]))).toBe(1)
    expect(left.bytes()).toEqual(Buffer.from([3]))
    expect(left.events).toEqual([])
    b.close()
    expect(left.events).toEqual(["end", "closed"])
    expect(b.write(new Uint8Array(1))).toBe(TCP_PIPE)
  } finally {
    ns.dispose()
  }
})

test("a failed allocation before any byte uses no credit, and the retry sends everything", async () => {
  const memory = scarceMemory()
  const ns = await NetNamespace.create(undefined, { allocate: memory.allocate })
  try {
    const incoming = reader()
    const [a, b] = pathPair(ns, silent, incoming.sink)
    memory.runOut()
    expect(a.write(new Uint8Array(10))).toBe(TCP_NO_BUFFERS)
    expect(a.writableNow()).toBe(true)
    expect(incoming.chunks).toEqual([])
    memory.restore()
    expect(fill(a)).toEqual({ sent: WINDOW, stopped: AGAIN })
    expect(b.write(new Uint8Array(1))).toBe(1)
    expect(incoming.events).toEqual([])
  } finally {
    ns.dispose()
  }
})

test("a failed allocation after some bytes returns their count and refuses the rest", async () => {
  const memory = scarceMemory()
  const ns = await NetNamespace.create(undefined, { allocate: memory.allocate })
  try {
    const incoming = reader()
    const [a] = pathPair(ns, silent, incoming.sink)
    const bytes = Uint8Array.from({ length: 200_000 }, (_, at) => at % 251)
    memory.runOut(2)
    expect(a.write(bytes)).toBe(2 * CHUNK)
    expect(a.write(bytes.subarray(2 * CHUNK))).toBe(TCP_NO_BUFFERS)
    memory.restore()
    expect(a.write(bytes.subarray(2 * CHUNK))).toBe(bytes.byteLength - 2 * CHUNK)
    expect(incoming.bytes().equals(Buffer.from(bytes))).toBe(true)
    expect(fill(a)).toEqual({ sent: WINDOW - bytes.byteLength, stopped: AGAIN })
  } finally {
    ns.dispose()
  }
})

test("a failure while bytes wait for a reader keeps them, and the shared buffer still fills", async () => {
  const memory = scarceMemory()
  const ns = await NetNamespace.create(undefined, { allocate: memory.allocate })
  try {
    const waiting: LoopbackSocket[] = []
    listen(ns, 8080, (socket) => waiting.push(socket))
    const client = dial(ns, 8080).socket
    client.write(new Uint8Array([1]))
    client.write(new Uint8Array([2]))
    memory.runOut()
    // The second write's buffer has room, so this needs no memory.
    expect(client.write(new Uint8Array([3]))).toBe(1)
    expect(client.write(new Uint8Array(CHUNK))).toBe(TCP_NO_BUFFERS)
    const incoming = reader()
    waiting[0]!.receive(incoming.sink)
    expect(incoming.bytes()).toEqual(Buffer.from([1, 2, 3]))
    memory.restore()
    expect(client.write(new Uint8Array([4]))).toBe(1)
    expect(incoming.bytes()).toEqual(Buffer.from([1, 2, 3, 4]))
  } finally {
    ns.dispose()
  }
})

test("a writer waiting for credit wakes and gets the failure instead of waiting again", async () => {
  const memory = scarceMemory()
  const ns = await NetNamespace.create(undefined, { allocate: memory.allocate })
  try {
    const events = reader()
    const [a, b] = pathPair(ns, events.sink, silent)
    fill(a)
    const woken = a.writable()
    memory.runOut()
    expect(a.write(new Uint8Array(1))).toBe(AGAIN)
    b.consumed(CHUNK)
    await woken
    expect(events.events).toEqual(["writable"])
    expect(a.write(new Uint8Array(1))).toBe(TCP_NO_BUFFERS)
    await a.writable()
    memory.restore()
    expect(fill(a)).toEqual({ sent: CHUNK, stopped: AGAIN })
    const closing = a.writable()
    b.close()
    await closing
  } finally {
    ns.dispose()
  }
})

test("a datagram with no memory is dropped whole and costs the receiver nothing", async () => {
  const memory = scarceMemory()
  const ns = await NetNamespace.create(undefined, { allocate: memory.allocate })
  try {
    let readable = 0
    const port = ns.bindDatagram(LOCAL, 0, { ...deaf, readable: () => readable++ })
    if (typeof port === "number") throw new Error(`bind: ${port}`)
    port.limit(1_024)
    memory.runOut()
    for (let i = 0; i < 100; i++)
      expect(port.deliver(IpFamily.V4, 9, new Uint8Array(1_000))).toBe(DatagramDelivery.Dropped)
    expect(readable).toBe(0)
    expect(port.head()).toBeUndefined()
    memory.restore()
    expect(port.deliver(IpFamily.V4, 9, new Uint8Array(1_000))).toBe(DatagramDelivery.First)
    expect(port.take(3, false).byteLength).toBe(3)
    expect(port.head()?.length).toBe(1_000)
    expect(port.take(3, true).byteLength).toBe(3)
    expect(port.head()).toBeUndefined()
    expect(readable).toBe(1)
  } finally {
    ns.dispose()
  }
})

const pathListener = (owner: object): PathListener => ({
  owner,
  handle: 1,
  pending: () => 0,
  accept() {},
})

test.each([false, true])(
  "a disposed namespace refuses all new work, used before: %p",
  async (used) => {
    const ns = await NetNamespace.create()
    const events = reader()
    let open: readonly [LoopbackSocket, LoopbackSocket] | undefined
    if (used) {
      listen(ns, 8080, () => {})
      expect(ns.listenAbstract("\0before", pathListener(ns))).toBe(0)
      expect(ns.bindDatagram(LOCAL, 7, deaf)).toBeObject()
      open = pathPair(ns, silent, events.sink)
    }
    expect(ns.reservePathListener()).toBe(true)
    ns.dispose()
    ns.dispose()

    expect(ns.createPair(silent, silent)).toBe(ENETDOWN)
    expect(ns.bindDatagram(LOCAL, 0, deaf)).toBe(ENETDOWN)
    expect(ns.bindDatagram(LOCAL, 7, deaf)).toBe(ENETDOWN)
    expect(listen(ns, 0, () => {})).toBe(ERROR)
    expect(listen(ns, 8080, () => {})).toBe(ERROR)
    expect(ns.connect(8080, silent)).toBe(TCP_REFUSED)
    expect(ns.connect(53, silent)).toBe(TCP_REFUSED)
    // A bind that was waiting on the filesystem finds the namespace gone.
    expect(ns.listenPath(KEY, pathListener(ns))).toBe(ENETDOWN)
    expect(ns.reservePathListener()).toBe(false)
    expect(ns.listenAbstract("\0after", pathListener(ns))).toBe(ENETDOWN)
    expect(ns.connectPath(KEY, silent)).toBeGreaterThan(0)
    expect(ns.connectAbstract("\0before", silent)).toBeGreaterThan(0)
    expect(ns.datagramTo(53)).toBeUndefined()
    expect(Array.from(ns.activeListeners())).toEqual([])
    expect(open?.[0].write(new Uint8Array(1)) ?? TCP_PIPE).toBe(TCP_PIPE)
    expect(events.events.filter((event) => event === "end")).toHaveLength(used ? 1 : 0)
  },
)

test("a socket's close callback cannot open new work while the namespace is disposed", async () => {
  const ns = await NetNamespace.create()
  const results: unknown[] = []
  listen(ns, 8080, () => {})
  const retry = () => {
    results.push(
      ns.createPair(silent, silent),
      ns.connect(8080, silent),
      listen(ns, 9090, () => {}),
    )
  }
  pathPair(ns, silent, { data() {}, end: retry })
  ns.dispose()
  expect(results).toEqual([ENETDOWN, TCP_REFUSED, ERROR])
})

test("disposal closes every socket and port and wakes every writer when callbacks throw", async () => {
  const ns = await NetNamespace.create()
  const failing = (name: string): SocketSink => ({
    data() {},
    end() {
      throw new Error(name)
    },
  })
  const incoming = reader()
  const [first, firstPeer] = pathPair(ns, silent, failing("first"))
  const [second] = pathPair(ns, silent, failing("second"))
  const [writer, writerPeer] = pathPair(ns, silent, incoming.sink)
  fill(writer)
  const woken = writer.writable()
  let watched = 0
  const ports = [7, 8].map((number) => ns.bindDatagram(LOCAL, number, deaf))
  for (const port of ports) {
    if (typeof port === "number") throw new Error(`bind: ${port}`)
    port.watchClose(() => {
      watched++
      throw new Error(`port ${port.local.port}`)
    })
    port.watchClose(() => watched++)
  }

  const failures: string[] = []
  try {
    ns.dispose()
  } catch (error) {
    if (!(error instanceof AggregateError)) throw error
    failures.push(...error.errors.map((each: Error) => each.message))
  }
  expect(failures).toEqual(["first", "second", "port 7", "port 8"])
  expect(watched).toBe(4)
  await woken
  const before = incoming.chunks.length
  for (const socket of [first, firstPeer, second, writer, writerPeer])
    expect(socket.write(new Uint8Array(3))).toBe(TCP_PIPE)
  expect(incoming.chunks).toHaveLength(before)
  expect(incoming.events).toContain("end")
  expect(ports.every((port) => typeof port === "object" && !port.live)).toBe(true)
  ns.dispose()
})

test("closing a backlog wakes every waiter when one throws, and a disposal's one failure is itself", async () => {
  const queue = new BacklogWaitQueue()
  const outcomes: string[] = []
  queue.wait(() => {
    throw new Error("waiter")
  })
  queue.wait((outcome) => void outcomes.push(outcome))
  expect(() => queue.close()).toThrow("waiter")
  expect(outcomes).toEqual([BacklogOutcome.Closed])
  expect(queue.size).toBe(0)

  const ns = await NetNamespace.create()
  pathPair(ns, silent, {
    data() {},
    end() {
      throw new Error("only")
    },
  })
  expect(() => ns.dispose()).toThrow("only")
})

type Change = (ns: NetNamespace, owner: object) => void
const changes: readonly (readonly [string, Change])[] = [
  ["disposes the namespace", (ns) => ns.dispose()],
  ["closes the listener", (ns, owner) => ns.release(owner)],
]

test.each(changes)("a TCP backlog callback that %s admits no connection", async (_name, change) => {
  const ns = await NetNamespace.create()
  try {
    const owner = {}
    let accepted = 0
    const bound = ns.listen(8080, {
      owner,
      handle: 1,
      local: { ...LOCAL, port: 8080 },
      backlogLimit: 1,
      pending() {
        change(ns, owner)
        return 0
      },
      accept: () => accepted++,
    })
    ns.commitListener(ns.address(bound)!)
    const events = reader()
    expect(ns.connect(8080, events.sink)).toBe(TCP_REFUSED)
    expect(accepted).toBe(0)
    expect(events.events).toEqual([])
  } finally {
    ns.dispose()
  }
})

const unixChanges = changes.concat([
  [
    "replaces the listener",
    (ns, owner) => {
      ns.release(owner)
      ns.listenAbstract("\0name", pathListener(ns))
      ns.reservePathListener()
      ns.listenPath(KEY, pathListener(ns))
    },
  ],
])

test.each(unixChanges)(
  "a Unix backlog callback that %s admits no connection",
  async (_name, change) => {
    for (const abstract of [true, false]) {
      const ns = await NetNamespace.create()
      try {
        const owner = {}
        let accepted = 0
        const listener: PathListener = {
          owner,
          handle: 1,
          pending() {
            change(ns, owner)
            return 0
          },
          accept: () => accepted++,
        }
        if (!abstract) ns.reservePathListener()
        expect(
          abstract ? ns.listenAbstract("\0name", listener) : ns.listenPath(KEY, listener),
        ).toBe(0)
        const connected = abstract
          ? ns.connectAbstract("\0name", silent)
          : ns.connectPath(KEY, silent)
        expect(connected).toBe(ECONNREFUSED)
        expect(accepted).toBe(0)
      } finally {
        ns.dispose()
      }
    }
  },
)

test("an accept that disposes the namespace refuses, and one that throws leaves nothing open", async () => {
  const gone = await NetNamespace.create()
  listen(gone, 8080, () => gone.dispose())
  expect(gone.connect(8080, silent)).toBe(TCP_REFUSED)

  const ns = await NetNamespace.create()
  try {
    let servers = 0
    listen(ns, 8080, () => {
      servers++
      throw new Error("accept")
    })
    expect(
      ns.listenAbstract("\0name", {
        ...pathListener(ns),
        accept: () => {
          throw new Error("accept")
        },
      }),
    ).toBe(0)
    // More failures than there are socket records or Unix pairs.
    for (let i = 0; i < 300; i++) {
      expect(() => ns.connect(8080, silent)).toThrow("accept")
      expect(() => ns.connectAbstract("\0name", silent)).toThrow("accept")
    }
    expect(servers).toBe(300)
    pathPair(ns)
  } finally {
    ns.dispose()
  }
})
