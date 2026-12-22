import {
  takeSignal,
  requestSignal,
  setSignalDisposition,
  SignalDisposition,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { expect, test } from "bun:test"
import {
  EADDRINUSE,
  EAGAIN,
  EBADF,
  EFAULT,
  EINVAL,
  ENOPROTOOPT,
  ENOTSUP,
  ENOBUFS,
  EINTR,
} from "../core/control/errno.js"
import {
  NET_WORD_CANCEL,
  NET_WORD_STATE,
  NET_STATE_PENDING,
  NET_CANCEL_SET,
  NET_MSG_WAITALL,
  NET_MSG_PEEK,
  NET_MSG_CMSG_CLOEXEC,
  NET_MSG_CTRUNC,
  NET_MSG_DONTWAIT,
  NET_SO_PEERCRED,
  NET_SOL_SOCKET,
  NET_DOMAIN_UNIX,
  NET_TYPE_STREAM,
  NET_SCM_MAX_FD,
} from "../browser/net/socket-lane-layout.js"
import { encodeWireSockAddr } from "../browser/net/wire-sock-addr.js"
import { createNetHarness, type SocketWorkerRig as Rig } from "./fixtures/n1-socket-harness.js"

const socket = { domain: NET_DOMAIN_UNIX, type: NET_TYPE_STREAM, protocol: 0 }
const bytes = (text: string) => new TextEncoder().encode(text)
const text = (data: Uint8Array) => new TextDecoder().decode(data)
async function pair(w: Rig) {
  const result = await w.call<{ errno: number; fds: [number, number] }>({
    op: "socketpair",
    ...socket,
  })
  expect(result.errno).toBe(0)
  return result.fds
}
function send(w: Rig, fd: number, fds: readonly number[], data = "ab", flags = 0) {
  return w.call<{ errno: number; written: number }>({
    op: "sendmsg",
    fd,
    fds,
    data: bytes(data),
    flags,
  })
}
function recv(w: Rig, fd: number, capacity = 4, flags = 0, len = 128) {
  return w.call<{ errno: number; data: Uint8Array; flags: number; fds: number[] }>({
    op: "recvmsg",
    fd,
    len,
    capacity,
    flags,
  })
}
async function file(w: Rig, path = "/file") {
  return (await w.call<{ fd: number }>({ op: "openFile", path })).fd
}
async function creds(w: Rig, fd: number) {
  const result = await w.call<{ errno: number; value: Uint8Array }>({
    op: "getsockopt",
    fd,
    level: NET_SOL_SOCKET,
    optname: NET_SO_PEERCRED,
    bufLen: 12,
  })
  if (result.errno) return result.errno
  expect(result.value.length).toBe(12)
  return Array.from(new Int32Array(result.value.buffer))
}

test("Unix messages retain the original grant, duplicate on peek and split at rights boundaries", async () => {
  const h = await createNetHarness()
  try {
    const w = await h.spawnWorker()
    const [tx, rx] = await pair(w)
    await h.fs.writeFile("/file", "hello")
    const src = await file(w)
    expect(await send(w, tx, [src])).toEqual({ errno: 0, written: 2 })
    expect(await send(w, tx, [src], "cd")).toEqual({ errno: 0, written: 2 })
    await w.call({ op: "close", fd: src })
    expect(await file(w, "/other")).toBe(src)
    expect(
      await w.call({ op: "recvmsg", fd: rx, len: 10, capacity: 1, flags: 0, fault: true }),
    ).toMatchObject({ errno: EFAULT })
    const peek = await recv(w, rx, 1, NET_MSG_PEEK)
    expect(peek.errno).toBe(0)
    expect(text(peek.data)).toBe("ab")
    expect(peek.fds).toHaveLength(1)
    const a = await recv(w, rx, 1, NET_MSG_CMSG_CLOEXEC)
    expect(text(a.data)).toBe("ab")
    expect(a.fds).toHaveLength(1)
    expect(a.fds).not.toEqual(peek.fds)
    expect(await w.call({ op: "cloexec", fd: a.fds[0]! })).toBe(true)
    expect(await w.call({ op: "cloexec", fd: peek.fds[0]! })).toBe(false)
    const dup = await w.call<{ fd: number }>({ op: "dup", fd: a.fds[0]! })
    expect(await w.call({ op: "cloexec", fd: dup.fd })).toBe(false)
    const inherited = await w.call<number[]>({ op: "execFds" })
    expect(inherited).toContain(dup.fd)
    expect(inherited).not.toContain(a.fds[0]!)
    expect(await w.call({ op: "wasiRead", fd: dup.fd, len: 2 })).toMatchObject({
      errno: 0,
      data: bytes("he"),
    })
    expect(await w.call({ op: "wasiRead", fd: peek.fds[0]!, len: 10 })).toMatchObject({
      errno: 0,
      data: bytes("llo"),
    })
    const b = await recv(w, rx, 1, 0, 1)
    expect(text(b.data)).toBe("c")
    expect(b.fds).toHaveLength(1)
    expect(await recv(w, rx)).toMatchObject({ data: bytes("d"), fds: [] })
  } finally {
    await h.dispose()
  }
}, 30000)

test("invalid batches send nothing, plain reads discard rights, small controls flag truncation", async () => {
  const h = await createNetHarness()
  try {
    const w = await h.spawnWorker()
    const [tx, rx] = await pair(w)
    const src = await file(w)
    expect((await send(w, tx, [src, tx])).errno).toBe(ENOTSUP)
    expect((await send(w, tx, [src, 9999])).errno).toBe(EBADF)
    expect((await send(w, tx, Array(NET_SCM_MAX_FD + 1).fill(src))).errno).toBe(EINVAL)
    expect((await recv(w, rx, 0, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
    for (const capacity of [0, 1]) {
      expect((await send(w, tx, [src, src])).errno).toBe(0)
      const got = await recv(w, rx, capacity)
      expect(got.flags).toBe(NET_MSG_CTRUNC)
      expect(got.fds).toHaveLength(capacity)
    }
    await send(w, tx, [src])
    expect(await w.call({ op: "wasiRead", fd: rx, len: 8 })).toMatchObject({
      errno: 0,
      data: bytes("ab"),
    })
    await send(w, tx, [], "z")
    expect(await recv(w, rx)).toMatchObject({ errno: 0, fds: [], data: bytes("z") })
  } finally {
    await h.dispose()
  }
}, 30000)

test("SCM_RIGHTS fits the available slots and reports control truncation at EMFILE", async () => {
  const h = await createNetHarness()
  try {
    const w = await h.spawnWorker()
    const [tx, rx] = await pair(w)
    const src = await file(w)
    const { fds } = await w.call<{ fds: number[] }>({ op: "fillFds", seedPath: "/seed" })
    await send(w, tx, [src, src])
    await w.call({ op: "close", fd: fds[0]! })
    expect(await recv(w, rx)).toMatchObject({ errno: 0, flags: NET_MSG_CTRUNC, fds: [fds[0]!] })
    await send(w, tx, [src])
    expect(await recv(w, rx)).toMatchObject({ errno: 0, flags: NET_MSG_CTRUNC, fds: [] })
  } finally {
    await h.dispose()
  }
}, 30000)

test("a trusted directory listener exchanges scoped file grants, credentials and bytes", async () => {
  const h = await createNetHarness()
  const dir = await h.fs.directoryHandle("/")
  const options = {
    directory: dir.handle,
    name: "service",
    credentials: { pid: 77, uid: 1000, gid: 1000 },
  }
  try {
    const listener = await h.router.listenLocal(options)
    const queue: unknown[] = []
    const waiters: ((value: unknown) => void)[] = []
    listener.port.onmessage = ({ data }) => {
      const waiting = waiters.shift()
      if (waiting) waiting(data)
      else queue.push(data)
    }
    const next = () =>
      queue.length
        ? Promise.resolve(queue.shift())
        : new Promise<unknown>((resolve) => waiters.push(resolve))
    const duplicate = await h.router.listenLocal(options).catch((e) => e)
    expect(duplicate).toMatchObject({ errno: EADDRINUSE })
    await h.fs.writeFile("/keymap", "layout")
    const keymap = await listener.openFile(dir.handle, "keymap")
    await h.fs.remove("/keymap")
    dir.release()
    const w = await h.spawnWorker()
    const { fd } = await w.call<{ fd: number }>({ op: "socket", ...socket })
    expect(await creds(w, fd)).toBe(ENOPROTOOPT)
    const addr = encodeWireSockAddr({ domain: NET_DOMAIN_UNIX, path: "/service" })!
    expect(await w.call({ op: "connect", fd, addr })).toEqual({ errno: 0 })
    const accepted = (await next()) as {
      client: number
      credentials: { pid: number; uid: number; gid: number }
    }
    expect(await creds(w, fd)).toEqual([77, 1000, 1000])
    const [left, right] = await pair(w)
    const expected = accepted.credentials
    expect(await creds(w, left)).toEqual([expected.pid, expected.uid, expected.gid])
    expect(await creds(w, right)).toEqual(await creds(w, left))
    expect(
      await w.call({
        op: "setsockopt",
        fd,
        level: NET_SOL_SOCKET,
        optname: NET_SO_PEERCRED,
        value: new Uint8Array(12),
      }),
    ).toEqual({ errno: ENOPROTOOPT })
    await h.fs.writeFile("/file", "abcdef")
    const source = await file(w)
    const { client } = accepted
    listener.port.postMessage({ op: "receive", client, id: 1, length: 128, capacity: 1 })
    expect(await send(w, fd, [source])).toEqual({ errno: 0, written: 2 })
    await w.call({ op: "close", fd: source })
    const message = (await next()) as { handles: { id: string }[] }
    expect(message).toMatchObject({ errno: 0, data: bytes("ab"), truncated: false })
    const handle = message.handles[0]!.id
    listener.port.postMessage({ op: "read", id: 2, handle, offset: 1n, length: 3 })
    expect(await next()).toMatchObject({ errno: 0, data: bytes("bcd") })
    listener.port.postMessage({
      op: "send",
      id: 3,
      client,
      handles: [handle, keymap],
      data: bytes("back"),
    })
    expect(await next()).toMatchObject({ errno: 0, count: 4 })
    listener.port.postMessage({ op: "release", id: 4, handle })
    expect(await next()).toMatchObject({ errno: 0 })
    const response = await recv(w, fd)
    expect(text(response.data)).toBe("back")
    expect(await w.call({ op: "wasiRead", fd: response.fds[0]!, len: 6 })).toMatchObject({
      errno: 0,
      data: bytes("abcdef"),
    })
    expect(await w.call({ op: "wasiRead", fd: response.fds[1]!, len: 6 })).toMatchObject({
      errno: 0,
      data: bytes("layout"),
    })
    expect(
      await w.call({ op: "wasiWrite", fd: response.fds[1]!, data: bytes("bad") }),
    ).not.toMatchObject({ errno: 0 })
    await h.fs.remove("/service")
    await h.fs.writeFile("/service", "replacement")
    await listener.close()
    expect(await h.fs.readText("/service")).toBe("replacement")
    listener.port.close()
  } finally {
    dir.release()
    await h.dispose()
  }
}, 30000)

function interrupt(w: Rig) {
  const transport = w.signals!.transport
  setSignalDisposition(transport.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  requestSignal(transport, Signal.SIGUSR1)
}

test("cancellation during retain releases the hold before EINTR and sends no byte", async () => {
  const retained = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let releases = 0
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async retainTransferFds(params) {
        await base.retainTransferFds(params)
        retained.resolve()
        await resume.promise
      },
      async releaseTransferFds(token) {
        await base.releaseTransferFds(token)
        releases++
      },
    }),
  })
  try {
    const w = await h.spawnWorker({ withSignals: true })
    const [tx, rx] = await pair(w)
    const sending = send(w, tx, [await file(w)])
    await retained.promise
    interrupt(w)
    const header = new Int32Array(w.laneSab)
    while (Atomics.load(header, NET_WORD_CANCEL) !== NET_CANCEL_SET) await Bun.sleep(1)
    resume.resolve()
    expect((await sending).errno).toBe(EINTR)
    expect(releases).toBe(1)
    takeSignal(w.signals!.transport.signalState, w.signals!.transport.interrupt)
    expect((await recv(w, rx, 1, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
  } finally {
    resume.resolve()
    await h.dispose()
  }
}, 30000)

test("cancellation before installation restarts the reserved read while a sibling gets EAGAIN", async () => {
  const entered = Promise.withResolvers<void>()
  const canceled = Promise.withResolvers<void>()
  let attempts = 0
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async installReceivedFds(params) {
        attempts++
        entered.resolve()
        await canceled.promise
        return base.installReceivedFds(params)
      },
      async cancelReceivedFds(params) {
        await base.cancelReceivedFds(params)
        canceled.resolve()
      },
    }),
  })
  try {
    const w = await h.spawnWorker({ withSignals: true, restartPolicy: "restart-allowed" })
    const other = await h.spawnWorker({ siblingOf: w.identity })
    const [tx, rx] = await pair(w)
    await send(w, tx, [await file(w)])
    const reading = recv(w, rx)
    await entered.promise
    expect((await recv(other, rx, 1, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
    interrupt(w)
    const result = await reading
    expect(result).toMatchObject({ errno: 0, data: bytes("ab") })
    expect(result.fds).toHaveLength(1)
    expect(attempts).toBe(2)
  } finally {
    canceled.resolve()
    await h.dispose()
  }
}, 30000)

test("interrupted blocking MSG_WAITALL while a sibling holds rights reservation returns EINTR, not EAGAIN", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async installReceivedFds(params) {
        entered.resolve()
        await release.promise
        return base.installReceivedFds(params)
      },
    }),
  })
  try {
    const w = await h.spawnWorker()
    const other = await h.spawnWorker({ siblingOf: w.identity, withSignals: true })
    const [tx, rx] = await pair(w)
    await send(w, tx, [await file(w)])
    const first = recv(w, rx)
    await entered.promise
    const blocked = recv(other, rx, 1, NET_MSG_WAITALL, 128)
    const otherHeader = new Int32Array(other.laneSab)
    while (Atomics.load(otherHeader, NET_WORD_STATE) !== NET_STATE_PENDING) await Bun.sleep(1)
    interrupt(other)
    expect((await blocked).errno).toBe(EINTR)
    release.resolve()
    const got = await first
    expect(got).toMatchObject({ errno: 0, data: bytes("ab") })
    expect(got.fds).toHaveLength(1)
  } finally {
    release.resolve()
    await h.dispose()
  }
}, 30000)

test("a lost install reply is replayed by transaction without allocating a second descriptor", async () => {
  let lost = true
  let installed = -1
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async installReceivedFds(params) {
        const result = await base.installReceivedFds(params)
        if (!lost) return result
        lost = false
        installed = result.slots[0]!.fd
        throw new Error("reply lost after commit")
      },
    }),
  })
  try {
    const w = await h.spawnWorker()
    const [tx, rx] = await pair(w)
    await send(w, tx, [await file(w)])
    const got = await recv(w, rx)
    expect(got.fds).toEqual([installed])
    expect(await file(w, "/next")).toBe(installed + 1)
    expect((await recv(w, rx, 1, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
  } finally {
    await h.dispose()
  }
}, 30000)

test("a post-commit replacement survives failed adoption without replaying bytes", async () => {
  const ready = Promise.withResolvers<number[]>()
  const resume = Promise.withResolvers<void>()
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async installReceivedFds(params) {
        const result = await base.installReceivedFds(params)
        ready.resolve(result.slots.map((slot) => slot.fd))
        await resume.promise
        return result
      },
    }),
  })
  try {
    const w = await h.spawnWorker()
    const sibling = await h.spawnWorker({ siblingOf: w.identity })
    const [tx, rx] = await pair(w)
    const src = await file(w)
    await send(w, tx, [src, src])
    const reading = recv(w, rx)
    const installed = await ready.promise
    await sibling.call({ op: "close", fd: installed[1]! })
    const replacement = await file(sibling, "/replacement")
    expect(replacement).toBe(installed[1]!)
    resume.resolve()
    expect((await reading).errno).toBe(EBADF)
    expect(await file(w, "/next")).toBe(installed[0]!)
    expect(
      await sibling.call({ op: "wasiWrite", fd: replacement, data: bytes("ok") }),
    ).toMatchObject({ errno: 0 })
    expect((await recv(w, rx, 1, NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
  } finally {
    resume.resolve()
    await h.dispose()
  }
}, 30000)

test("the maximum array fits the lane and the quota covers every socket of a sender", async () => {
  const h = await createNetHarness()
  try {
    const w = await h.spawnWorker()
    const [tx, rx] = await pair(w)
    const [other] = await pair(w)
    const src = await file(w)
    const fds = Array<number>(NET_SCM_MAX_FD).fill(src)
    for (let i = 0; i < 4; i++) expect((await send(w, tx, fds)).errno).toBe(0)
    expect((await send(w, other, fds)).errno).toBe(ENOBUFS)
    const got = await recv(w, rx, NET_SCM_MAX_FD)
    expect(new Set(got.fds).size).toBe(NET_SCM_MAX_FD)
    expect(got.flags).toBe(0)
    expect((await send(w, other, fds)).errno).toBe(0)
  } finally {
    await h.dispose()
  }
}, 30000)

test("separate guest tables exchange grants and retain connect-time identities", async () => {
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async socketCredentials(ref) {
        const auth = await base.socketCredentials(ref)
        return { ...auth, pid: ref.contextKey }
      },
    }),
  })
  try {
    const client = await h.spawnWorker()
    const server = await h.spawnWorker()
    const fd = (await client.call<{ fd: number }>({ op: "socket", ...socket })).fd
    const listening = (await server.call<{ fd: number }>({ op: "socket", ...socket })).fd
    const addr = encodeWireSockAddr({ domain: NET_DOMAIN_UNIX, path: "/transfer" })!
    expect(await server.call({ op: "bind", fd: listening, addr })).toEqual({ errno: 0 })
    expect(await server.call({ op: "listen", fd: listening, backlog: 2 })).toEqual({ errno: 0 })
    expect(await client.call({ op: "connect", fd, addr })).toEqual({ errno: 0 })
    const accepted = (await server.call<{ fd: number }>({ op: "accept4", fd: listening, flags: 0 }))
      .fd
    expect(await creds(client, fd)).toEqual([server.identity.contextKey, 1000, 1000])
    expect(await creds(server, accepted)).toEqual([client.identity.contextKey, 1000, 1000])
    await h.fs.writeFile("/file", "hello")
    const src = await file(client)
    expect(await send(client, fd, [src], "one")).toEqual({ errno: 0, written: 3 })
    await client.call({ op: "close", fd: src })
    const got = await recv(server, accepted)
    expect(got.fds).toHaveLength(1)
    expect(await server.call({ op: "wasiRead", fd: got.fds[0]!, len: 2 })).toMatchObject({
      errno: 0,
      data: bytes("he"),
    })
    await send(server, accepted, got.fds, "two")
    const back = await recv(client, fd)
    expect(await client.call({ op: "wasiRead", fd: back.fds[0]!, len: 4 })).toMatchObject({
      errno: 0,
      data: bytes("llo"),
    })
  } finally {
    await h.dispose()
  }
}, 30000)

test("zero progress releases rights, a short write commits once, and teardown drains the rest", async () => {
  const outstanding = new Set<string>()
  const h = await createNetHarness({
    wrapBridge: (base) => ({
      ...base,
      async retainTransferFds(params) {
        await base.retainTransferFds(params)
        outstanding.add(params.token)
      },
      async releaseTransferFds(token) {
        await base.releaseTransferFds(token)
        outstanding.delete(token)
      },
    }),
  })
  try {
    const w = await h.spawnWorker()
    const [tx, rx] = await pair(w)
    const src = await file(w)
    const block = "x".repeat(65536)
    let total = 0
    while (total < 1048576) {
      const result = await send(w, tx, [], block, NET_MSG_DONTWAIT)
      expect(result.errno).toBe(0)
      total += result.written
    }
    expect((await send(w, tx, [src], "busy", NET_MSG_DONTWAIT)).errno).toBe(EAGAIN)
    expect(outstanding.size).toBe(0)
    const prefix = await recv(w, rx, 0, 0, 7)
    expect(prefix.data.length).toBe(7)
    const short = await send(w, tx, [src], block, NET_MSG_DONTWAIT)
    expect(short).toEqual({ errno: 0, written: 7 })
    const drained = await recv(w, rx, 1, NET_MSG_WAITALL, total)
    expect(drained.data.length).toBe(total - 7)
    expect(drained.fds).toHaveLength(0)
    const last = await recv(w, rx)
    expect(last.fds).toHaveLength(1)
    expect(last.data).toHaveLength(7)
    await send(w, tx, [src])
  } finally {
    await h.dispose()
  }
  expect(outstanding.size).toBe(0)
}, 30000)
