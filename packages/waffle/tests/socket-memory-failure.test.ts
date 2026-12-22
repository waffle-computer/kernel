// Sends that find the page out of memory, through the kernel's sockets and the synchronous
// ring host. Refused bytes cost no credit, the connection keeps working and nobody hangs.
import { expect, test } from "bun:test"
import { EAGAIN, ECONNREFUSED, ENOBUFS } from "../core/control/errno.js"
import { NetHelper, NetNamespace } from "../browser/net/helper.js"
import { NetHost } from "../browser/net/host.js"
import { AGAIN, ERROR } from "../browser/net/protocol.js"
import { createRing } from "../browser/net/ring.js"
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_UNIX,
  NET_MSG_DONTWAIT,
  NET_MSG_PEEK,
  NET_PROTO_TCP,
  NET_SO_ERROR,
  NET_SOL_SOCKET,
  NET_TYPE_STREAM,
} from "../browser/net/socket-lane-layout.js"
import { sendTo, udp, v4, withTable } from "./datagram-table.js"
import {
  createNetHarness,
  startLoopbackListener,
  type SocketWorkerRig,
} from "./fixtures/n1-socket-harness.js"
import { scarceMemory } from "./fixtures/scarce-memory.js"

const WINDOW = 1 << 20
/** What one allocation of the engine and one frame of a socket lane both hold. */
const CHUNK = 65_536
const HANG_MS = 30_000

interface Sent {
  readonly errno: number
  readonly written: number
}
interface Received {
  readonly errno: number
  readonly data: Uint8Array
  readonly fds: readonly number[]
}

const pattern = (length: number) => Uint8Array.from({ length }, (_, at) => at % 251)
const send = (w: SocketWorkerRig, fd: number, data: Uint8Array, flags = 0) =>
  w.call<Sent>({ op: "send", fd, data, flags })
const sendRights = (w: SocketWorkerRig, fd: number, data: Uint8Array, fds: readonly number[]) =>
  w.call<Sent>({ op: "sendmsg", fd, data, flags: NET_MSG_DONTWAIT, fds })
const receive = (w: SocketWorkerRig, fd: number, len: number, flags = NET_MSG_DONTWAIT) =>
  w.call<Received>({ op: "recvmsg", fd, len, capacity: 4, flags })

async function unixPair(w: SocketWorkerRig): Promise<[number, number]> {
  const made = await w.call<{ errno: number; fds: [number, number] }>({
    op: "socketpair",
    domain: NET_DOMAIN_UNIX,
    type: NET_TYPE_STREAM,
    protocol: 0,
  })
  expect(made.errno).toBe(0)
  return made.fds
}

async function tcpPair(w: SocketWorkerRig): Promise<[number, number]> {
  const listener = await startLoopbackListener(w)
  const { fd } = await w.call<{ fd: number }>({
    op: "socket",
    domain: NET_DOMAIN_INET4,
    type: NET_TYPE_STREAM,
    protocol: NET_PROTO_TCP,
  })
  expect(await w.call({ op: "connect", fd, addr: listener.addr })).toEqual({ errno: 0 })
  const accepted = await w.call<{ fd: number }>({ op: "accept4", fd: listener.fd, flags: 0 })
  return [fd, accepted.fd]
}

async function socketError(w: SocketWorkerRig, fd: number): Promise<number> {
  const option = await w.call<{ value: Uint8Array }>({
    op: "getsockopt",
    fd,
    level: NET_SOL_SOCKET,
    optname: NET_SO_ERROR,
    bufLen: 4,
  })
  return new DataView(option.value.buffer, option.value.byteOffset).getInt32(0, true)
}

/** Everything queued on `fd`, read without waiting. */
async function drain(w: SocketWorkerRig, fd: number): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  for (;;) {
    const got = await receive(w, fd, CHUNK)
    if (got.errno === EAGAIN) return Buffer.concat(chunks)
    expect(got.errno).toBe(0)
    chunks.push(got.data)
  }
}

test.each([
  ["TCP", tcpPair],
  ["Unix", unixPair],
] as const)(
  "a %s send with no memory fails with ENOBUFS or stops short, and the socket keeps working",
  async (_name, connect) => {
    const memory = scarceMemory()
    const h = await createNetHarness({ network: memory })
    try {
      const w = await h.spawnWorker({ memoryPages: 64 })
      const [tx, rx] = await connect(w)
      const data = pattern(3 * CHUNK + 1_000)

      memory.runOut()
      expect(await send(w, tx, data)).toMatchObject({ errno: ENOBUFS, written: 0 })
      expect(await socketError(w, tx)).toBe(0)
      expect((await receive(w, rx, 1)).errno).toBe(EAGAIN)

      // Two lane frames arrive before the third finds no memory.
      memory.runOut(2)
      expect(await send(w, tx, data)).toMatchObject({ errno: 0, written: 2 * CHUNK })
      expect(await send(w, tx, data.subarray(2 * CHUNK))).toMatchObject({ errno: ENOBUFS })
      memory.restore()
      expect(await send(w, tx, data.subarray(2 * CHUNK))).toMatchObject({
        errno: 0,
        written: CHUNK + 1_000,
      })

      // The refused bytes used no credit: exactly the rest of the window is left.
      const rest = new Uint8Array(WINDOW - data.byteLength)
      expect(await send(w, tx, rest)).toMatchObject({ errno: 0, written: rest.byteLength })
      expect((await send(w, tx, new Uint8Array(1), NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
      const got = await drain(w, rx)
      expect(got.byteLength).toBe(WINDOW)
      expect(got.subarray(0, data.byteLength).equals(Buffer.from(data))).toBe(true)
      expect(await send(w, rx, new Uint8Array([7]))).toMatchObject({ errno: 0, written: 1 })
      expect((await receive(w, tx, 9)).data).toEqual(new Uint8Array([7]))
    } finally {
      await h.dispose()
    }
  },
  HANG_MS,
)

test(
  "a send parked for credit returns its count when the woken write finds no memory",
  async () => {
    const memory = scarceMemory()
    const h = await createNetHarness({ network: memory })
    try {
      const w = await h.spawnWorker({ memoryPages: 64 })
      const peer = await h.spawnWorker({ siblingOf: w.identity, memoryPages: 64 })
      const [tx, rx] = await unixPair(w)
      const [otherTx, otherRx] = await unixPair(w)
      // Sixteen buffers fill the window; the bytes after it wait for the reader, then for memory.
      memory.runOut(WINDOW / CHUNK)
      const sending = send(w, tx, new Uint8Array(WINDOW + CHUNK))
      const peek = {
        op: "recv",
        fd: rx,
        len: WINDOW,
        flags: NET_MSG_PEEK | NET_MSG_DONTWAIT,
      } as const
      while ((await peer.call<{ data: Uint8Array }>(peek)).data.byteLength < WINDOW)
        await Bun.sleep(1)
      expect((await drain(peer, rx)).byteLength).toBe(WINDOW)
      expect(await sending).toMatchObject({ errno: 0, written: WINDOW })
      expect(await send(w, otherTx, new Uint8Array(1))).toMatchObject({ errno: ENOBUFS })

      memory.restore()
      expect(await send(w, otherTx, new Uint8Array([5]))).toMatchObject({ errno: 0, written: 1 })
      expect((await receive(peer, otherRx, 9)).data).toEqual(new Uint8Array([5]))
      expect(await send(w, tx, new Uint8Array([6]))).toMatchObject({ errno: 0, written: 1 })
    } finally {
      await h.dispose()
    }
  },
  HANG_MS,
)

test(
  "descriptors go with the first bytes of a short send, and a send without any releases them",
  async () => {
    const memory = scarceMemory()
    const held = new Set<string>()
    let retained = 0
    const h = await createNetHarness({
      network: memory,
      wrapBridge: (base) => ({
        ...base,
        async retainTransferFds(params) {
          retained++
          held.add(params.token)
          await base.retainTransferFds(params)
        },
        async releaseTransferFds(token) {
          await base.releaseTransferFds(token)
          held.delete(token)
        },
      }),
    })
    try {
      const w = await h.spawnWorker({ memoryPages: 64 })
      const [tx, rx] = await unixPair(w)
      const { fd } = await w.call<{ fd: number }>({ op: "openFile", path: "/file" })
      const data = pattern(CHUNK + 10)

      memory.runOut()
      expect(await sendRights(w, tx, data, [fd])).toEqual({ errno: ENOBUFS, written: 0 })
      expect([retained, held.size]).toEqual([1, 0])
      expect((await receive(w, rx, 9)).errno).toBe(EAGAIN)

      memory.runOut(1)
      expect(await sendRights(w, tx, data, [fd])).toEqual({ errno: 0, written: CHUNK })
      expect([retained, held.size]).toEqual([2, 1])
      memory.restore()
      expect(await send(w, tx, data.subarray(CHUNK))).toMatchObject({ errno: 0, written: 10 })

      const first = await receive(w, rx, 100)
      expect(first.fds).toHaveLength(1)
      expect(first.data).toEqual(data.slice(0, 100))
      for (let read = first.data.byteLength; read < data.byteLength;) {
        const next = await receive(w, rx, CHUNK)
        expect(next).toMatchObject({ errno: 0, fds: [] })
        read += next.data.byteLength
      }
      expect(held.size).toBe(0)
    } finally {
      await h.dispose()
    }
  },
  HANG_MS,
)

test("a datagram dropped for want of memory succeeds and leaves pending errors alone", async () => {
  const memory = scarceMemory()
  await withTable((table) => {
    const server = udp(table)
    expect(server.datagram!.bind(v4("127.0.0.1", 4_000))).toBe(0)
    const client = udp(table)
    const to = v4("127.0.0.1", 4_000)
    server.setSoError(ECONNREFUSED)
    memory.runOut()
    // An unbound sender still binds itself, and the drop reports no failure.
    expect(sendTo(client, new Uint8Array(500), to, undefined)).toBe(0)
    expect(client.localAddr).toMatchObject({ address: "0.0.0.0" })
    expect([client.peekSoError(), server.peekSoError()]).toEqual([0, ECONNREFUSED])
    expect(server.datagram!.receive(500, true)).toBeUndefined()

    // A connected peer nobody is bound to still refuses.
    const refused = udp(table)
    expect(refused.datagram!.connect(v4("127.0.0.1", 4_001), undefined)).toBe(0)
    expect(sendTo(refused, new Uint8Array(1), undefined, undefined)).toBe(0)
    expect(refused.peekSoError()).toBe(ECONNREFUSED)

    memory.restore()
    expect(sendTo(client, new Uint8Array([1, 2]), to, undefined)).toBe(0)
    expect(server.datagram!.receive(500, false)?.bytes).toEqual(new Uint8Array([1, 2]))
    expect(server.peekSoError()).toBe(ECONNREFUSED)
  }, memory)
})

test("a ring host's write with no memory reports ENOBUFS once and the connection survives", async () => {
  const memory = scarceMemory()
  const namespace = await NetNamespace.create(undefined, memory)
  const peers = Array.from({ length: 2 }, () => {
    const ring = createRing()
    const helper = new NetHelper(ring, () => Promise.reject(new Error("no fetch")), {}, namespace)
    const host = new NetHost(ring, (request) => helper.handle(request), undefined, { shared: true })
    return { helper, host }
  })
  const [server, client] = peers.map(({ host }) => host) as [NetHost, NetHost]
  const poll = async <T>(read: () => T, ready: (value: T) => boolean): Promise<T> => {
    for (;;) {
      const value = read()
      if (ready(value)) return value
      await Bun.sleep(1)
    }
  }
  try {
    const listener = server.listen("127.0.0.1", 0)
    const conn = client.connect("127.0.0.1", server.localPort(listener))
    const accepted = await poll(
      () => server.accept(listener),
      (handle) => handle > 0,
    )
    const data = pattern(3 * CHUNK)
    memory.runOut()
    expect(client.write(conn, data)).toBe(ERROR)
    expect(JSON.parse(String(client.error(conn))).code).toBe("ENOBUFS")
    expect(client.socketState(conn)).toMatchObject({ writable: true, hangup: false })
    expect(client.socketState(conn).error).toBeUndefined()
    memory.runOut(1)
    expect(client.write(conn, data)).toBe(CHUNK)
    expect(client.write(conn, data.subarray(CHUNK))).toBe(ERROR)
    memory.restore()
    expect(client.write(conn, data.subarray(CHUNK))).toBe(2 * CHUNK)
    expect(client.write(conn, new Uint8Array(WINDOW))).toBe(WINDOW - data.byteLength)
    expect(client.write(conn, new Uint8Array(1))).toBe(AGAIN)

    const chunks: Uint8Array[] = []
    let size = 0
    while (size < WINDOW) {
      const got = await poll(
        () => server.read(accepted, CHUNK),
        (value) => value instanceof Uint8Array,
      )
      chunks.push(got as Uint8Array)
      size += (got as Uint8Array).byteLength
    }
    const received = Buffer.concat(chunks).subarray(0, data.byteLength)
    expect(received.equals(Buffer.from(data))).toBe(true)
    expect(server.write(accepted, new Uint8Array([9]))).toBe(1)
  } finally {
    for (const { host } of peers) host.dispose()
    for (const { helper } of peers) helper.dispose()
    namespace.dispose()
  }
})
