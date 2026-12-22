// What the loopback engine promises about caller code: a callback, or a field read from a caller's
// object, may dispose, throw or call back in, and nothing half-made is left behind.
import { expect, test } from "bun:test"
import { EADDRINUSE, ENETDOWN } from "../core/control/errno.js"
import type { DatagramPort, DatagramReceiver } from "../browser/net/datagram-port.js"
import { KernelSocketTable, NetDomain, NetProtocol, NetType } from "../browser/net/endpoints.js"
import type { LoopbackSocket, SocketSink } from "../browser/net/loopback-socket.js"
import {
  BACKLOG_FULL,
  NetNamespace,
  TCP_IN_USE,
  type PathListener,
  type TcpListener,
} from "../browser/net/namespace.js"
import { IpFamily } from "../browser/net/net-constants.js"
import { ERROR, type PeerAddr } from "../browser/net/protocol.js"
import { ECONNREFUSED, ENOBUFS } from "../browser/net/unix-status.js"

const LOCAL = { address: "127.0.0.1", family: IpFamily.V4 } as const
const KEY = { rootIno: 1, mountKey: 1, ino: 1 }
const NAME = "\0name"
const silent: SocketSink = { data() {}, end() {} }
const deaf: DatagramReceiver = {
  sourceFor: (family, port) => ({ address: "127.0.0.1", family, port }),
  readable() {},
}

const fail = (name: string) => () => {
  throw new Error(name)
}

/** The messages `run` throws: one error's own, or each of several reported together. */
function failures(run: () => unknown): string[] {
  try {
    run()
  } catch (error) {
    return messages(error)
  }
  return []
}

function messages(error: unknown): string[] {
  if (error instanceof AggregateError) return error.errors.flatMap(messages)
  return [(error as Error).message]
}

/** `value`, whose field `key` runs `code` each time it is read. */
function reading<T extends object, K extends keyof T>(value: T, key: K, code: () => void): T {
  const inner = value[key]
  return Object.defineProperty({ ...value }, key, {
    enumerable: true,
    get() {
      code()
      return inner
    },
  })
}

const tcp = (overrides: Partial<TcpListener> = {}): TcpListener => ({
  owner: KEY,
  handle: 1,
  local: { ...LOCAL, port: 0 },
  accept() {},
  ...overrides,
})

const unix = (overrides: Partial<PathListener> = {}): PathListener => ({
  owner: KEY,
  handle: 1,
  pending: () => 0,
  accept() {},
  ...overrides,
})

function bind(ns: NetNamespace, port: number, receiver = deaf): DatagramPort {
  const bound = ns.bindDatagram(LOCAL, port, receiver)
  if (typeof bound === "number") throw new Error(`bind: ${bound}`)
  return bound
}

type Entry = (ns: NetNamespace, code: () => void) => unknown
const entries: readonly (readonly [string, Entry, number])[] = [
  [
    "a UDP bind's address",
    (ns, code) => ns.bindDatagram(reading(LOCAL, "address", code), 7, deaf),
    ENETDOWN,
  ],
  ["a TCP listener's address", (ns, code) => ns.listen(7, reading(tcp(), "local", code)), ERROR],
  [
    "a TCP listener's port field",
    (ns, code) => ns.listen(7, tcp({ local: reading({ ...LOCAL, port: 0 }, "port", code) })),
    ERROR,
  ],
  [
    "an abstract listener's owner",
    (ns, code) => ns.listenAbstract(NAME, reading(unix(), "owner", code)),
    ENETDOWN,
  ],
  [
    "a path listener's handle",
    (ns, code) => {
      ns.reservePathListener()
      return ns.listenPath(KEY, reading(unix(), "handle", code))
    },
    ENETDOWN,
  ],
  [
    "a path listener's key",
    (ns, code) => {
      ns.reservePathListener()
      return ns.listenPath(reading(KEY, "ino", code), unix())
    },
    ENETDOWN,
  ],
]

test.each(entries)("%s is read once, and may dispose the namespace", async (_name, run, status) => {
  const live = await NetNamespace.create()
  let reads = 0
  run(live, () => reads++)
  expect(reads).toBe(1)
  live.dispose()

  const gone = await NetNamespace.create()
  expect(run(gone, () => gone.dispose())).toBe(status)
  expect(gone.datagramTo(7)).toBeUndefined()
  expect(gone.address(7)).toBeUndefined()
  expect(gone.getAbstractListener(NAME)).toBeUndefined()
  expect(gone.getPathListener(KEY)).toBeUndefined()
})

test("a port taken while a bind reads its address is refused and stays with its first owner", async () => {
  const ns = await NetNamespace.create()
  try {
    let first: DatagramPort | undefined
    const local = reading(LOCAL, "address", () => {
      first = bind(ns, 7)
    })
    expect(ns.bindDatagram(local, 7, deaf)).toBe(EADDRINUSE)
    expect(ns.datagramTo(7)).toBe(first)

    const owner = {}
    const listener = reading(tcp(), "local", () => {
      expect(ns.listen(7, tcp({ owner }))).toBe(7)
    })
    expect(ns.listen(7, listener)).toBe(TCP_IN_USE)
    ns.unlisten(owner, 1)
    expect(ns.address(7)).toBeUndefined()
  } finally {
    ns.dispose()
  }
})

test.each(["accepting", "backlogLimit", "accept"] as const)(
  "a Unix listener whose %s disposes the namespace as it is read accepts nothing",
  async (field) => {
    for (const abstract of [true, false]) {
      const ns = await NetNamespace.create()
      let accepted = 0
      const listener = reading(
        unix({ accepting: true, backlogLimit: 1, accept: () => accepted++ }),
        field,
        () => ns.dispose(),
      )
      if (!abstract) ns.reservePathListener()
      expect(abstract ? ns.listenAbstract(NAME, listener) : ns.listenPath(KEY, listener)).toBe(0)
      const connected = abstract ? ns.connectAbstract(NAME, silent) : ns.connectPath(KEY, silent)
      expect(connected).toBe(ECONNREFUSED)
      expect(accepted).toBe(0)
    }
  },
)

/** The listener slots pathname and abstract sockets share. */
const UNIX_LISTENERS = 128
/** The records connected ends and bound UDP ports share. */
const RECORDS = 512
/** Connections between pathname or abstract sockets, and pairs. */
const UNIX_PAIRS = 128
const TCP_LISTENERS = 1024

test("a name bound while a path listener is read cannot take the slot reserved for it", async () => {
  const ns = await NetNamespace.create()
  try {
    for (let index = 1; index < UNIX_LISTENERS; index++)
      expect(ns.listenAbstract(`${NAME}${index}`, unix())).toBe(0)
    expect(ns.reservePathListener()).toBe(true)
    let nested: number | undefined
    const listener = reading(unix(), "handle", () => {
      nested = ns.listenAbstract(NAME, unix())
    })
    expect(ns.listenPath(KEY, listener)).toBe(0)
    expect(nested).toBe(ENOBUFS)
    expect(ns.reservePathListener()).toBe(false)
  } finally {
    ns.dispose()
  }
})

test("a path bind whose reads throw gives its slot back once", async () => {
  const ns = await NetNamespace.create()
  try {
    expect(ns.reservePathListener()).toBe(true)
    const key = reading(KEY, "ino", fail("key"))
    expect(failures(() => ns.listenPath(key, unix()))).toEqual(["key"])
    expect(ns.reservePathListener()).toBe(true)
    const listener = reading(unix(), "owner", fail("owner"))
    expect(failures(() => ns.listenPath(KEY, listener))).toEqual(["owner"])

    let slots = 0
    while (ns.reservePathListener()) slots++
    expect(slots).toBe(UNIX_LISTENERS)
  } finally {
    ns.dispose()
  }
})

test.each(["accepting", "backlogLimit", "accept", "pending"] as const)(
  "a connect made while a Unix listener's %s is read cannot overfill its backlog",
  async (field) => {
    for (const abstract of [true, false]) {
      const ns = await NetNamespace.create()
      const connect = () =>
        abstract ? ns.connectAbstract(NAME, silent) : ns.connectPath(KEY, silent)
      let queued = 0
      let nested: LoopbackSocket | number | undefined
      let entered = false
      const listener = reading(
        unix({
          accepting: true,
          backlogLimit: 1,
          pending: () => queued,
          accept: () => queued++,
        }),
        field,
        () => {
          if (entered) return
          entered = true
          nested = connect()
        },
      )
      if (!abstract) ns.reservePathListener()
      expect(abstract ? ns.listenAbstract(NAME, listener) : ns.listenPath(KEY, listener)).toBe(0)
      expect(connect()).toBe(BACKLOG_FULL)
      expect(typeof nested).toBe("object")
      expect(queued).toBe(1)
      ns.dispose()
    }
  },
)

test("a TCP connect obeys the backlog limit set while it counts the connections waiting", async () => {
  const ns = await NetNamespace.create()
  try {
    let queued = 0
    let lower = false
    ns.listen(
      8080,
      tcp({
        backlogLimit: 2,
        pending: () => {
          if (lower) ns.updateListener(local, { backlogLimit: 1 })
          return queued
        },
        accept: () => queued++,
      }),
    )
    const local = ns.address(8080)!
    ns.commitListener(local)
    expect(typeof ns.connect(8080, silent)).toBe("object")
    lower = true
    expect(ns.connect(8080, silent)).toBe(BACKLOG_FULL)
    expect(queued).toBe(1)
  } finally {
    ns.dispose()
  }
})

/** Each fills a quota to its last place, then takes that place from inside the call that wants it. */
type LastPlace = (ns: NetNamespace) => { outer: unknown; nested: unknown }
const lastPlaces: readonly (readonly [string, LastPlace, number])[] = [
  [
    "abstract name",
    (ns) => {
      for (let index = 1; index < UNIX_LISTENERS; index++)
        ns.listenAbstract(`${NAME}${index}`, unix())
      let nested: unknown
      const take = () => (nested = ns.listenAbstract(NAME, unix()))
      return { outer: ns.listenAbstract("\0last", reading(unix(), "handle", take)), nested }
    },
    ENOBUFS,
  ],
  [
    "TCP listener",
    (ns) => {
      // The reserved DNS port holds one.
      for (let index = 2; index < TCP_LISTENERS; index++) ns.listen(index + 1000, tcp())
      let nested: unknown
      const take = () => (nested = ns.listen(7, tcp()))
      return { outer: ns.listen(8, reading(tcp(), "local", take)), nested }
    },
    ERROR,
  ],
  [
    "socket record, for a UDP port",
    (ns) => {
      // The reserved DNS port holds one.
      for (let index = 2; index < RECORDS; index++) bind(ns, index + 1000)
      let nested: unknown
      const take = () => (nested = ns.bindDatagram(LOCAL, 7, deaf))
      return { outer: ns.bindDatagram(reading(LOCAL, "address", take), 8, deaf), nested }
    },
    ENOBUFS,
  ],
  [
    "socket records, for a TCP connection",
    (ns) => {
      // The reserved DNS port holds one, and a connection takes two.
      for (let index = 3; index < RECORDS; index++) bind(ns, index + 1000)
      let nested: unknown
      const pending = () => {
        nested ??= ns.bindDatagram(LOCAL, 7, deaf)
        return 0
      }
      ns.listen(8080, tcp({ backlogLimit: 1, pending }))
      ns.commitListener(ns.address(8080)!)
      return { outer: ns.connect(8080, silent), nested }
    },
    ERROR,
  ],
  [
    "Unix pair",
    (ns) => {
      for (let index = 1; index < UNIX_PAIRS; index++) ns.createPair(silent, silent)
      let nested: unknown
      const pending = () => {
        nested ??= ns.createPair(silent, silent)
        return 0
      }
      ns.listenAbstract(NAME, unix({ pending }))
      return { outer: ns.connectAbstract(NAME, silent), nested }
    },
    ENOBUFS,
  ],
]

test.each(lastPlaces)("the last %s goes to one caller", async (_name, run, refusal) => {
  const ns = await NetNamespace.create()
  try {
    const { outer, nested } = run(ns)
    expect(outer).toBe(refusal)
    const taken = typeof nested === "object" || nested === 0 || nested === 7
    expect(taken).toBe(true)
  } finally {
    ns.dispose()
  }
})

test("a port its receiver closes while naming the source gets no datagram", async () => {
  const ns = await NetNamespace.create()
  try {
    const sender = bind(ns, 9)
    let served = 0
    const close = (port: number): DatagramReceiver => ({
      sourceFor: (family, from) => {
        ns.datagramTo(port)?.close()
        return { address: "127.0.0.1", family, port: from }
      },
      readable: () => served++,
      serve: port === 7 ? () => served++ : undefined,
    })
    for (const number of [7, 8]) {
      const port = bind(ns, number, close(number))
      expect(port.deliver(IpFamily.V4, 9, new Uint8Array(1), sender)).toBeUndefined()
      expect(port.head()).toBeUndefined()
    }
    expect(served).toBe(0)
  } finally {
    ns.dispose()
  }
})

test("queued datagrams keep the sender each arrived from", async () => {
  const ns = await NetNamespace.create()
  try {
    // One object for every datagram, changed in between.
    const shared: PeerAddr = { ...LOCAL, port: 0 }
    const port = bind(ns, 7, {
      sourceFor: (_family, from) => {
        shared.port = from
        return shared
      },
      readable() {},
    })
    port.deliver(IpFamily.V4, 1234, new Uint8Array([1]))
    port.deliver(IpFamily.V4, 5678, new Uint8Array([2]))
    port.queue(shared, new Uint8Array([3]))
    shared.port = 1
    shared.address = "changed"

    const seen: (readonly [number, number, string])[] = []
    for (let head = port.head(); head; head = port.head()) {
      const peeked: PeerAddr = head.source
      expect(() => (peeked.port = 9999)).toThrow(TypeError)
      const { source } = port.head()!
      seen.push([port.take(1, true)[0]!, source.port, source.address])
    }
    expect(seen).toEqual([
      [1, 1234, LOCAL.address],
      [2, 5678, LOCAL.address],
      [3, 5678, LOCAL.address],
    ])
  } finally {
    ns.dispose()
  }
})

test("a close reports both the end and the close callback that threw", async () => {
  const sink: SocketSink = { data() {}, end: fail("end"), peerClosed: fail("closed") }
  for (const close of ["socket", "namespace"]) {
    const ns = await NetNamespace.create()
    const pair = ns.createPair(silent, sink)
    if (typeof pair === "number") throw new Error(`createPair: ${pair}`)
    expect(failures(() => (close === "socket" ? pair[0].close() : ns.dispose()))).toEqual([
      "end",
      "closed",
    ])
    expect(failures(() => ns.dispose())).toEqual([])
  }
})

test("a failed accept is reported with what closing its connection raised", async () => {
  const ns = await NetNamespace.create()
  try {
    const servers: LoopbackSocket[] = []
    const accept = (socket: LoopbackSocket) => {
      servers.push(socket)
      socket.receive({ data() {}, end() {}, peerClosed: fail("rollback") })
      throw new Error("accept")
    }
    ns.listen(8080, tcp({ accept: (_peer, _local, socket) => accept(socket) }))
    ns.commitListener(ns.address(8080)!)
    ns.listenAbstract(NAME, unix({ accept }))
    expect(failures(() => ns.connect(8080, silent))).toEqual(["accept", "rollback"])
    expect(failures(() => ns.connectAbstract(NAME, silent))).toEqual(["accept", "rollback"])
    expect(servers.map((socket) => socket.writableNow())).toEqual([false, false])
  } finally {
    ns.dispose()
  }
})

test("a listening socket's close resets every client and tells every observer, whatever throws", async () => {
  const ns = await NetNamespace.create()
  const table = new KernelSocketTable(ns)
  try {
    const listener = table.createSocket(NetDomain.INET4, NetType.STREAM, NetProtocol.DEFAULT)
    if ("error" in listener) throw new Error(`socket: ${listener.error}`)
    const any = { domain: NetDomain.INET4, address: "127.0.0.1", port: 8080 } as const
    expect(table.bindTcp(listener, any)).toBe(0)
    expect(table.listen(listener, 4)).toBe(0)
    const resets: boolean[] = []
    for (const name of ["first", "second"])
      ns.connect(8080, {
        ...silent,
        peerClosed: (reset) => {
          resets.push(reset)
          throw new Error(name)
        },
      })
    let told = 0
    listener.onStateChange(fail("observer"))
    listener.onStateChange(() => told++)

    expect(failures(() => table.onLastRef(listener.id))).toEqual(["first", "second", "observer"])
    expect(resets).toEqual([true, true])
    expect(told).toBe(1)
    expect(listener.destroyed).toBe(true)
    expect(table.size).toBe(0)
  } finally {
    table.dispose()
    ns.dispose()
  }
})
