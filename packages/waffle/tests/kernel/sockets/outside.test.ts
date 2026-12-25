/** What the page is told of connections that it holds. */
import { expect, spyOn, test } from "bun:test"
import { NetConnectError } from "../../../browser/net/outbound.ts"
import {
  SharedStore,
  Kernel,
  Ready,
  F,
  P,
  PAGE_OWNER,
  WOULD_BLOCK,
  kernelLayout,
  Ctl,
  EpollBit,
  Errno,
  Domain,
  NetErrno,
  Option,
  Socket,
  newAddress,
  SocketType,
} from "../core.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { DNS_PORT } from "../../../kernel/sockets/names.ts"
import { IpFamily } from "../../../browser/net/net-constants.ts"
import { BYTES_AT_ONCE } from "../../../kernel/core/page.ts"
import { listeningIn } from "../../../kernel/sockets/listening.ts"
import { Outside, type Server } from "../../../kernel/sockets/outside.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"

const at = kernelLayout({ pages: 64 })
const PORT = 80
/** No server at all. */
const NOBODY: Server = { port: PORT, number: 0, family: IpFamily.V4 }
const byte = new Uint8Array(1)
/** More than anything takes that is due at once. */
const MOST_TURNS = 100
const ignore = (): void => {}

/** The page, a Worker, and what the page's sockets need. */
function world() {
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const page = new Kernel(memory, at, PAGE_OWNER)
  return { page, one: new Kernel(memory, at, 0), core: pageCore(page, modules) }
}

test("whoever waits all the time is woken by what comes after the news it was given", () => {
  const { page, one } = world()
  const { epolls } = addedTo(page)
  const [reader, writer] = [page.createHost(PAGE_OWNER), one.createHost(0)]
  const epoll = epolls.create(reader, true)
  const [from, to] = page.pipe(reader, false) as readonly [number, number]
  epolls.control(reader, epoll, Ctl.ADD, from, Ready.In | EpollBit.ET, from, 0)
  const pipe = page.fileWord(page.file(reader, to), F.Target)
  const send = (): number => one.writePipe(writer, pipe, false, byte)
  const wait = (isLasting: boolean): number =>
    epolls.wait(reader, epoll, 8, false, ignore, isLasting)
  const isWoken = (work: () => void): boolean => {
    const before = page.proc(reader, P.Wake)
    work()
    return page.proc(reader, P.Wake) !== before
  }
  send()
  expect(wait(true)).toBe(1)
  expect(isWoken(send)).toBe(true)
  // A program asks again when it wants to know more.
  expect(wait(false)).toBe(1)
  expect(isWoken(send)).toBe(false)
  expect(wait(false)).toBe(1)
  expect(wait(false)).toBe(WOULD_BLOCK)
  expect(isWoken(send)).toBe(true)
})

test("a holder that was stopped leaves the tables to whoever has its row next", async () => {
  const { page, one, core } = world()
  const stopped = await Outside.start(page, { core })
  // It finds the lock taken, and will look again.
  one.lock()
  await Bun.sleep(20)
  one.commit()
  await stopped.stop()
  let changes = 0
  page.mutex.onDropped = () => void changes++
  await Bun.sleep(20)
  expect(changes).toBe(0)
  const next = await Outside.start(page, { core })
  expect(next.slot).toBe(stopped.slot)
  await expect(stopped.dial(NOBODY)).rejects.toThrow("errno 8")
  await stopped.stop()
  await expect(next.dial(NOBODY)).rejects.toThrow("errno 14")
  await next.stop()
})

test("a connection has the family of its server, and leads to no other server on that port", async () => {
  const { page, one, core } = world()
  const { sockets } = addedTo(one)
  const slot = one.createHost(0)
  const outside = await Outside.start(page, { core })
  for (const domain of [Domain.INET4, Domain.INET6]) {
    const fd = sockets.open(slot, domain, SocketType.STREAM, true, true)
    const file = one.file(slot, fd)
    expect(sockets.bind(file, { ...newAddress(), domain, port: PORT })).toBe(0)
    expect(sockets.listen(file, 1)).toBe(0)
    const server = listeningIn(outside.sockets)[0]!
    const connection = await outside.dial(server)
    const socket = outside.sockets.socketOf(page.file(outside.slot, connection.fd))
    expect(outside.sockets.get(socket, Socket.Domain)).toBe(domain)
    await expect(outside.dial({ ...server, number: server.number + 1 })).rejects.toThrow("errno 14")
    one.close(slot, fd)
    await expect(outside.dial(server)).rejects.toThrow("errno 14")
  }
  await outside.stop()
})

const FAMILIES = [
  [Domain.INET4, Domain.INET4],
  [Domain.INET6, Domain.INET6],
  [Domain.INET4, Domain.INET6],
  [Domain.INET6, Domain.INET4],
] as const
test.each(FAMILIES)(
  "of two servers on one port, of the families %i and %i, no connection for one reaches the other",
  async (firstDomain, secondDomain) => {
    const { page, one, core } = world()
    const { sockets } = addedTo(one)
    const outside = await Outside.start(page, { core })
    const way = {
      connect: () => Promise.reject(new NetConnectError("ECONNREFUSED", "nobody there")),
    }
    const gateway = await outside.gateway(way)
    const bound = (domain: Domain) => {
      const slot = one.createHost(0)
      one.setProc(slot, P.Gateway, gateway)
      const file = one.file(slot, sockets.open(slot, domain, SocketType.STREAM, true, true))
      expect(sockets.bind(file, { ...newAddress(), domain, port: PORT })).toBe(0)
      const hasSomebody = (): boolean => sockets.accept(slot, file, false, true, true) >= 0
      return { slot, file, hasSomebody }
    }
    const first = bound(firstDomain)
    // As long as it tries to reach another computer, the port is free for others.
    const host = new Uint8Array(firstDomain === Domain.INET6 ? 16 : 4).fill(9)
    const far = { ...newAddress(), domain: firstDomain, port: 1, isLocal: false, host }
    const reach = (): number => sockets.connect(first.slot, first.file, far, true)
    expect(reach()).toBe(-NetErrno.INPROGRESS)
    const second = bound(secondDomain)
    expect(sockets.listen(second.file, 1)).toBe(0)
    let failure = reach()
    for (; failure === -NetErrno.ALREADY; failure = reach()) await Bun.sleep(1)
    expect(failure).toBe(-NetErrno.CONNREFUSED)
    expect(sockets.listen(first.file, 1)).toBe(0)
    // In the order in which they began to listen.
    const [older, newer] = listeningIn(outside.sockets)
    // At one address the kernel takes the one whose socket is older. The core in TypeScript knows only the port.
    const hasBoth = core !== undefined && firstDomain !== secondDomain
    const said = await outside.dial(older!).then(ignore, (error: Error) => error.message)
    expect(said).toBe(hasBoth ? undefined : "errno 14")
    expect([first.hasSomebody(), second.hasSomebody()]).toEqual([false, hasBoth])
    await outside.dial(newer!)
    expect([first.hasSomebody(), second.hasSomebody()]).toEqual([true, false])
    await outside.stop()
  },
)

test("a Worker that holds connections and runs nothing is not sent away", async () => {
  const { page, one } = world()
  one.begin()
  const outside = await Outside.start(one)
  expect(page.retire(0, page.restingSince(0))).toBe(false)
  await outside.stop()
  expect(page.retire(0, page.restingSince(0))).toBe(true)
})

test("a closed connection leaves the next one with its number alone", async () => {
  const { page, one, core } = world()
  const { sockets } = addedTo(one)
  const server = one.createHost(0)
  const listener = one.file(
    server,
    sockets.open(server, Domain.INET4, SocketType.STREAM, true, true),
  )
  sockets.bind(listener, { ...newAddress(), port: PORT, isAny: true })
  sockets.listen(listener, 8)
  const outside = await Outside.start(page, { core })
  const here = listeningIn(outside.sockets)[0]!
  const closed = await outside.dial(here)
  await closed.close()
  const next = await outside.dial(here)
  expect(next.fd).toBe(closed.fd)
  await expect(closed.finish()).rejects.toThrow("errno 8")
  await closed.close()
  sockets.accept(server, listener, false, true, true)
  const other = one.file(server, sockets.accept(server, listener, false, true, true))
  await next.write(byte)
  expect(sockets.read(server, other, false, byte, false)).toBe(1)
  await outside.stop()
})

test("a connection leaves through the way that its program was given, and through no other", async () => {
  const { page, one, core } = world()
  const { sockets } = addedTo(one)
  const outside = await Outside.start(page, { core })
  const used: string[] = []
  const way = (name: string): Promise<number> =>
    outside.gateway({
      connect: ({ host }) => {
        used.push(`${name} to ${host}`)
        return Promise.reject(new NetConnectError("ECONNREFUSED", host))
      },
    })
  const [first, second] = [await way("first"), await way("second")]
  const leave = (gateway: number): number => {
    const slot = one.createHost(0)
    one.setProc(slot, P.Gateway, gateway)
    const file = one.file(slot, sockets.open(slot, Domain.INET4, SocketType.STREAM, true, true))
    return sockets.connect(
      slot,
      file,
      { ...newAddress(), port: PORT, isLocal: false, host: Uint8Array.of(192, 0, 2, 7) },
      true,
    )
  }
  expect([second, first, second + 1, 0].map(leave)).toEqual([
    -NetErrno.INPROGRESS,
    -NetErrno.INPROGRESS,
    -NetErrno.NETUNREACH,
    -NetErrno.NETUNREACH,
  ])
  for (let tries = 0; used.length < 2 && tries < 500; tries++) await Bun.sleep(5)
  expect(used.toSorted()).toEqual(["first to 192.0.2.7", "second to 192.0.2.7"])
  await outside.stop()
})

test("a gateway whose name server could not be loaded fails, and the next one loads it", async () => {
  const outcomes = [new TypeError("Failed to fetch dynamically imported module"), undefined]
  let loads = 0
  const { page, core } = world()
  const load = async () => {
    const failure = outcomes[loads++]
    if (failure) throw failure
    return import("../../../kernel/sockets/names.ts")
  }
  const outside = await Outside.start(page, { load, core })
  const way = { resolve: () => Promise.reject(new Error("nobody asks")) }
  await expect(outside.gateway(way)).rejects.toThrow("Failed to fetch")
  expect(await outside.gateway(way)).toBeGreaterThan(0)
  expect(await outside.gateway(way)).toBeGreaterThan(0)
  expect(loads).toBe(2)
  await outside.stop()
})

test("a name server that finds its port taken gives its sockets back, and the next gateway has it", async () => {
  const { page, one, core } = world()
  const { sockets } = addedTo(one)
  const program = one.createHost(0)
  const taken = one.file(
    program,
    sockets.open(program, Domain.INET4, SocketType.STREAM, true, true),
  )
  expect(sockets.bind(taken, { ...newAddress(), port: DNS_PORT })).toBe(0)
  const outside = await Outside.start(page, { core })
  const way = { resolve: () => Promise.reject(new Error("nobody asks")) }
  await expect(outside.gateway(way)).rejects.toThrow(`errno ${NetErrno.ADDRINUSE}`)
  one.end(program, 0)
  expect(await outside.gateway(way)).toBeGreaterThan(0)
  await outside.stop()
})

/** A server of the page, and how a program connects to it: the errno, and the descriptor of its socket. */
async function serving() {
  const { page, one, core } = world()
  const { sockets } = addedTo(one)
  const outside = await Outside.start(page, { core })
  const listener = await outside.listen(PORT, 8)
  const program = one.createHost(0)
  const dial = (): number => {
    const fd = sockets.open(program, Domain.INET4, SocketType.STREAM, true, true)
    expect(
      sockets.connect(program, one.file(program, fd), { ...newAddress(), port: PORT }, true),
    ).toBe(0)
    return fd
  }
  const read = (fd: number): number =>
    sockets.read(program, one.file(program, fd), false, new Uint8Array(CHUNK), false)
  return { page, one, outside, listener, program, dial, read }
}
const CHUNK = 65_536
const until = async (isTrue: () => boolean): Promise<void> => {
  while (!isTrue()) await Bun.sleep(1)
}

test("a listener goes on after its process had no descriptor left, and answers those who waited", async () => {
  const { page, outside, listener, dial } = await serving()
  const taken: number[] = []
  const over = outside.acceptAll(listener, ({ fd }) => void taken.push(fd)).catch(String)
  dial()
  await until(() => taken.length === 1)
  page.setProc(outside.slot, P.FileLimit, taken[0]! + 1)
  dial()
  dial()
  await Bun.sleep(30)
  expect(taken.length).toBe(1)
  page.setProc(outside.slot, P.FileLimit, 0)
  await until(() => taken.length === 3)
  await listener.close()
  expect(await over).toBe("Error: errno 8")
  await outside.stop()
})
test("a connection that nobody would hear of is closed, and the listener goes on", async () => {
  const { page, outside, listener, dial, read } = await serving()
  let taken = 0
  void outside.acceptAll(listener, () => void taken++).catch(ignore)
  const full = spyOn(addedTo(page).epolls, "control").mockReturnValue(-Errno.NOSPC)
  const lost = dial()
  await until(() => read(lost) !== -Errno.AGAIN)
  expect(taken).toBe(0)
  full.mockRestore()
  dial()
  await until(() => taken === 1)
  await outside.stop()
})
test("a start that finds no room for its epoll set leaves no process behind", async () => {
  const { page, core } = world()
  const full = spyOn(addedTo(page).epolls, "create").mockReturnValue(-Errno.NFILE)
  await expect(Outside.start(page, { core })).rejects.toThrow(`errno ${Errno.NFILE}`)
  expect(page.counts().processes).toBe(0)
  full.mockRestore()
  await (await Outside.start(page, { core })).stop()
})
test("a write whose bytes the page sends away while it waits for room is over", async () => {
  const { outside, listener, dial, read } = await serving()
  const program = dial()
  const connection = await outside.accept(listener)
  const bytes = new Uint8Array(2 * CHUNK)
  const writing = connection.write(bytes)
  await Bun.sleep(10)
  structuredClone(bytes, { transfer: [bytes.buffer] })
  expect(read(program)).toBe(CHUNK)
  await writing
  await outside.stop()
})
test("whoever found no room asks again when it came before the wait began", async () => {
  const { page, outside, listener, dial, read } = await serving()
  const program = dial()
  const connection = await outside.accept(listener)
  await connection.write(new Uint8Array(CHUNK))
  const looked = Promise.withResolvers<void>()
  // Rust makes the call in one of these, and TypeScript in the other.
  const looks = (["whenFree", "whenTaken"] as const).map((name) => {
    const plain = page[name].bind(page)
    return spyOn(page, name).mockImplementationOnce(async (change) => {
      const answer = await plain(change)
      expect(read(program)).toBe(CHUNK)
      // Whoever is told that the process was woken has heard of it by then.
      await Bun.sleep(10)
      looked.resolve()
      return answer
    })
  })
  let isWritten = false
  const writing = connection.write(byte).then(() => (isWritten = true))
  await looked.promise
  // The next look at the tables comes with a timer, and none runs out in here.
  for (let turn = 0; turn < MOST_TURNS; turn++) await Promise.resolve()
  expect(isWritten).toBe(true)
  await writing
  for (const look of looks) look.mockRestore()
  expect(read(program)).toBe(1)
  await outside.stop()
})
test("the next connection says nothing of the reset of the one before it", async () => {
  const { one, outside, listener, program, dial } = await serving()
  const { sockets } = addedTo(one)
  const send = (fd: number, bytes: number): number =>
    sockets.write(program, one.file(program, fd), false, new Uint8Array(bytes))
  const reset = dial()
  const first = await outside.accept(listener)
  // With the core in Rust, the page asks once more after so many, and hears of the reset then.
  expect(send(reset, BYTES_AT_ONCE)).toBe(BYTES_AT_ONCE)
  sockets.setOption(one.file(program, reset), Option.RESET, true)
  one.close(program, reset)
  expect((await first.read())?.length).toBe(BYTES_AT_ONCE)
  await first.close()
  const whole = dial()
  const next = await outside.accept(listener)
  expect(next.fd).toBe(first.fd)
  expect(send(whole, 1)).toBe(1)
  expect((await next.read())?.length).toBe(1)
  await outside.stop()
})
test("whoever waits for room in a connection hears at once that the page has closed it", async () => {
  const { outside, listener, dial } = await serving()
  dial()
  const connection = await outside.accept(listener)
  await connection.write(new Uint8Array(CHUNK))
  let end: unknown
  void connection.write(byte).catch((error: unknown) => (end = String(error)))
  await Bun.sleep(10)
  expect(end).toBeUndefined()
  await connection.close()
  // The next look at the tables comes with a timer, and none runs out in here.
  for (let turn = 0; turn < MOST_TURNS; turn++) await Promise.resolve()
  expect(end).toBe("Error: errno 8")
  await outside.stop()
})
