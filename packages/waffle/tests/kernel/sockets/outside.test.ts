/** What the page is told of connections that it holds. */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { WorkerJobs } from "../worker-jobs.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { socketWord } from "../audit/sockets.ts"
import { countsOf } from "../audit/counts.ts"
import { auditEpolls, epollsIn } from "../audit/epolls.ts"
import {
  comparisonKernel,
  createHost,
  endProcess,
  ProcessCalls,
  setProcessWord,
} from "../processes.ts"
import { afterAll, expect, spyOn, test } from "bun:test"
import { DnsRcode, DnsType, nameQuery, responseRcode } from "../../../browser/net/dns-message.ts"
import { NetConnectError } from "../../../browser/net/outbound.ts"
import { inet, inet6 } from "../core/socket-steps.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { P, PAGE_OWNER, PROC_BASE, WOULD_BLOCK, Errno } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Ctl, EpollBit } from "../../../kernel/tables/events.ts"
import { SocketsInRust } from "../../../kernel/core/sockets-in-rust.ts"
import { SocketsInTypeScript } from "../../../kernel/sockets/in-typescript.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { DNS_PORT, IpFamily } from "../../../browser/net/net-constants.ts"
import { isInRust } from "../core/files.ts"
import { BYTES_AT_ONCE, type PageCore } from "../../../kernel/core/page.ts"
import { PageInRust, type PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { EventsInRust } from "../../../kernel/core/events-in-rust.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { listeningIn, socketRows } from "../../../kernel/sockets/listening.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { PAGE_DATAGRAM_BYTES, type Server } from "../../../kernel/sockets/tables.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { workerOn } from "../page/beside.ts"
import { Sockets } from "../page/sockets.ts"
import { Client, everywhere, here, type Line, newPage } from "./clients.ts"
import { chooseForFile } from "../scene.ts"
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"

await chooseForFile(afterAll)

const at = kernelLayout({ pages: 64 })
const PORT = 80
/** No server at all. */
const NOBODY: Server = { port: PORT, number: 0, family: IpFamily.V4 }
const byte = new Uint8Array(1)
/** Has the lock now and then, and nothing else. */
const KEEPER = 3
const LOCKED_MS = 20
/** More than anything takes that is due at once. */
const MOST_TURNS = 100
const ignore = (): void => {}

const addressIn = (domain: Domain, port: number): Uint8Array =>
  domain === Domain.INET6 ? inet6(port) : inet(port)
/** Of nobody whom the page could reach. */
const farAway = (domain: Domain): Uint8Array =>
  domain === Domain.INET6
    ? inet6(
        1,
        Array.from({ length: 16 }, () => 9),
      )
    : inet(1, [9, 9, 9, 9])

/** Answers how the process asks for news of `from`: once, or as whoever waits all the time. */
type Wait = (isLasting: boolean) => number | undefined
const NEWS = Ready.In | EpollBit.ET
function waitInRust(core: PageInRust, reader: number, from: number): Wait {
  const news = core.socketsOf(reader, socketRows(core.kernel.words))
  const events = core.eventsOf(reader)
  const epoll = news.openNews()
  expect(epoll).toBeGreaterThanOrEqual(0)
  expect(news.watch(from, Ctl.ADD, NEWS)).toBe(0)
  return (isLasting) => (isLasting ? news.news(ignore) : events.wait(epoll, 8, ignore))
}
function waitInTypeScript(page: PageOwner, reader: number, from: number): Wait {
  const { epolls } = addedTo(comparisonKernel(page))
  const epoll = epolls.create(reader, true)
  expect(epoll).toBeGreaterThanOrEqual(0)
  expect(epolls.control(reader, epoll, Ctl.ADD, from, NEWS, from, 0)).toBe(0)
  return (isLasting) => epolls.wait(reader, epoll, 8, false, ignore, isLasting)
}

test("whoever waits all the time is woken by what comes after the news it was given", () => {
  const { page, beside, core } = newPage(at)
  const reader = createHost(page, PAGE_OWNER)
  const [from, to] = new ProcessCalls(page).pipe(reader)
  const wait = core ? waitInRust(core, reader, from) : waitInTypeScript(page, reader, from)
  const writer = beside.fork(makeTask(reader, page.proc(reader, P.Pid)))
  const send = (): number => beside.world.by.write(writer, to, byte)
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
  expect(wait(false)).toBe(core ? BLOCK : WOULD_BLOCK)
  expect(isWoken(send)).toBe(true)
})

test.skipIf(!isInRust())(
  "a page that has no TypeScript core holds every kind of connection",
  async () => {
    const { page, beside, core } = newPage(at)
    expect(page).toBeInstanceOf(PageInRust.Owner)
    const outside = await Outside.start(page, { core })
    const program = new Client(beside)

    const listener = await outside.listen(PORT, 1)
    const line = program.open()
    expect(line.connect(here(PORT))).toBe(0)
    const connection = await outside.accept(listener)
    expect((await outside.peerOf(connection)).pid).toBe(program.task.pid)
    await connection.write(byte)
    expect(line.read()).toEqual(byte)
    expect(line.write(byte)).toBe(1)
    expect(await connection.read()).toEqual(byte)
    await connection.finish()
    await outside.reset(connection)

    const server = program.open()
    expect(server.bind(here(PORT + 1))).toBe(0)
    expect(server.listen(1)).toBe(0)
    const there = listeningIn(outside.sockets).find(({ port }) => port === PORT + 1)!
    await (await outside.dial(there)).close()

    const gateway = await outside.gateway({
      resolve: () => Promise.reject(new Error("no names")),
      connect: ({ host }) => Promise.reject(new NetConnectError("ECONNREFUSED", host)),
    })
    const asker = new Client(beside, gateway)
    const question = asker.open(Domain.INET4, SocketType.DGRAM)
    const message = nameQuery("one.test", DnsType.A)!
    expect(question.sendTo(message, here(DNS_PORT))).toBe(message.length)
    let answer = question.receiveFrom()
    for (; typeof answer === "number"; answer = question.receiveFrom()) await Bun.sleep(1)
    expect(responseRcode(answer.bytes)).toBe(DnsRcode.ServFail)
    const far = asker.open()
    expect(far.connect(farAway(Domain.INET4))).toBe(-NetErrno.INPROGRESS)
    let errno = 0
    for (; errno === 0; errno = far.takeError()) await Bun.sleep(1)
    expect(errno).toBe(NetErrno.CONNREFUSED)
    await outside.closeGateway(gateway)
    await outside.stop()
  },
)

test("a holder that was stopped leaves the tables to whoever has its row next", async () => {
  const { page, core } = newPage(at)
  const lock = new LockKeeper(page, KEEPER)
  const stopped = await Outside.start(page, { core })
  // It finds the lock taken, and will look again.
  lock.take()
  await Bun.sleep(LOCKED_MS)
  lock.drop()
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
  const { page, beside, core } = newPage(at)
  const program = new Client(beside)
  const outside = await Outside.start(page, { core })
  for (const domain of [Domain.INET4, Domain.INET6]) {
    const line = program.open(domain)
    expect(line.bind(addressIn(domain, PORT))).toBe(0)
    expect(line.listen(1)).toBe(0)
    const server = listeningIn(outside.sockets)[0]!
    const connection = await outside.dial(server)
    expect(socketWord(page, outside.slot, connection.fd, Socket.Domain)).toBe(domain)
    const another = { ...server, number: server.number + 1 }
    expect(outside.isListening(server)).toBe(true)
    expect(outside.isListening(another)).toBe(false)
    await expect(outside.dial(another)).rejects.toThrow("errno 14")
    line.close()
    expect(outside.isListening(server)).toBe(false)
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
    const { page, beside, core } = newPage(at)
    const outside = await Outside.start(page, { core })
    const way = {
      connect: () => Promise.reject(new NetConnectError("ECONNREFUSED", "nobody there")),
    }
    const gateway = await outside.gateway(way)
    const bound = (domain: Domain) => {
      const line = new Client(beside, gateway).open(domain)
      // Without it Rust gives a second one no address that somebody has, as Linux does.
      expect(line.reuse()).toBe(0)
      expect(line.bind(addressIn(domain, PORT))).toBe(0)
      return { line, hasSomebody: (): boolean => line.accept() !== undefined }
    }
    const first = bound(firstDomain)
    // As long as it tries to reach another computer, the port is free for others.
    const reach = (): number => first.line.connect(farAway(firstDomain))
    expect(reach()).toBe(-NetErrno.INPROGRESS)
    const second = bound(secondDomain)
    expect(second.line.listen(1)).toBe(0)
    let failure = reach()
    for (; failure === -NetErrno.ALREADY; failure = reach()) await Bun.sleep(1)
    expect(failure).toBe(-NetErrno.CONNREFUSED)
    // Rust lets only one listen at an address, as Linux does.
    const isRefused = core !== undefined && firstDomain === secondDomain
    expect(first.line.listen(1)).toBe(isRefused ? -NetErrno.ADDRINUSE : 0)
    if (isRefused) return outside.stop()
    // In the order in which they began to listen.
    const [older, newer] = listeningIn(outside.sockets)
    // The core in TypeScript knows only the port, and lets two listen at one address too. The kernel takes the one whose socket is
    // older then.
    const looks = [outside.isListening(older!), outside.isListening(newer!)]
    expect(looks).toEqual([core !== undefined, true])
    const hasBoth = core !== undefined
    const dialOlder = () => outside.dial(older!).then(ignore, (error: Error) => error.message)
    expect(await dialOlder()).toBe(hasBoth ? undefined : "errno 14")
    expect([first.hasSomebody(), second.hasSomebody()]).toEqual([false, hasBoth])
    await outside.dial(newer!)
    expect([first.hasSomebody(), second.hasSomebody()]).toEqual([true, false])
    await outside.stop()
  },
)

/** Such a process is all that is left in the Worker. Only TypeScript gives it connections there: Rust holds them in the page. */
async function holdIn(worker: WorkerKernel): Promise<() => Promise<void>> {
  if (worker.core) {
    const slot = createHost(worker)
    return async () => endProcess(worker, slot, 0)
  }
  const outside = await Outside.start(comparisonKernel(worker))
  return () => outside.stop()
}
test("a Worker whose only process has no program is not sent away", async () => {
  const { page } = newPage(at)
  const { kernel: one } = workerOn(page.memory, at, 0, [])
  new WorkerJobs(one).begin()
  const letGo = await holdIn(one)
  const jobs = new WorkerJobs(page)
  expect(jobs.retire(0, page.restingSince(0))).toBe(false)
  await letGo()
  expect(jobs.retire(0, page.restingSince(0))).toBe(true)
})

test("a closed connection leaves the next one with its number alone", async () => {
  const { page, beside, core } = newPage(at)
  const listener = new Client(beside).open()
  listener.bind(everywhere(PORT))
  listener.listen(8)
  const outside = await Outside.start(page, { core })
  const server = listeningIn(outside.sockets)[0]!
  const closed = await outside.dial(server)
  await closed.close()
  const next = await outside.dial(server)
  expect(next.fd).toBe(closed.fd)
  await expect(closed.finish()).rejects.toThrow("errno 8")
  await closed.close()
  listener.accept()
  const other = listener.accept()!
  await next.write(byte)
  expect(other.take()).toBe(1)
  await outside.stop()
})

test("a connection leaves through the way that its program was given, and through no other", async () => {
  const { page, beside, core } = newPage(at)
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
  const leave = (gateway: number): number =>
    new Client(beside, gateway).open().connect(inet(PORT, [192, 0, 2, 7]))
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

/** As when no port is free. */
function refuseGateways() {
  const opening = isInRust()
    ? spyOn(SocketsInRust.prototype, "openGateway")
    : spyOn(SocketsInTypeScript.prototype, "openGateway")
  return opening.mockReturnValue(-NetErrno.ADDRINUSE)
}
const nobody = { connect: () => Promise.reject(new Error("nobody connects")) }
test("a gateway that the kernel refuses gives its socket back, and the next one works", async () => {
  const { page, core } = newPage(at)
  const outside = await Outside.start(page, { core })
  const before = countsOf(page)
  const refused = refuseGateways()
  await expect(outside.gateway(nobody)).rejects.toThrow(`errno ${NetErrno.ADDRINUSE}`)
  refused.mockRestore()
  expect(countsOf(page)).toEqual(before)
  const number = await outside.gateway(nobody)
  expect(number).toBeGreaterThan(0)
  await outside.closeGateway(number)
  await outside.closeGateway(number)
  expect(countsOf(page)).toEqual(before)
  await outside.stop()
})
test("whoever asks for a gateway hears why there is none, also when its socket can't be closed", async () => {
  const { page, core } = newPage(at)
  const outside = await Outside.start(page, { core })
  const refused = refuseGateways()
  const close = spyOn(page, "close").mockImplementation(() => {
    throw new Error("cannot close")
  })
  await expect(outside.gateway(nobody)).rejects.toThrow(`errno ${NetErrno.ADDRINUSE}`)
  expect(close).toHaveBeenCalledTimes(1)
  close.mockRestore()
  refused.mockRestore()
  await outside.stop()
})

test("a gateway whose name server could not be loaded fails, and the next one loads it", async () => {
  const outcomes = [new TypeError("Failed to fetch dynamically imported module"), undefined]
  let loads = 0
  const { page, core } = newPage(at)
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

const namesOnly = { resolve: () => Promise.reject(new Error("nobody asks")) }
async function anotherServer(kernel: PageOwner, core?: PageInRust): Promise<() => Promise<void>> {
  const other = await Outside.start(kernel, { core })
  await other.gateway(namesOnly)
  return () => other.stop()
}
/** No program gets the port of a name server, so only these can have it. Each answers how it gives the port back. */
const HOLDERS = {
  "another name server of the page": ({ page, core }: ReturnType<typeof newPage>) =>
    anotherServer(page, core),
  "a process in a Worker": async ({ page }: ReturnType<typeof newPage>) => {
    const one = workerOn(page.memory, at, 0, [])
    if (!one.kernel.core) return anotherServer(comparisonKernel(one.kernel))
    // Rust has a name server only in the page, but this process may have the port too.
    const slot = createHost(one.kernel)
    const sockets = new Sockets(one, makeTask(slot, page.proc(slot, P.Pid)))
    // Only for connections, so the name server has its socket for datagrams by the time that it fails.
    const fd = sockets.open(Domain.INET4, SocketType.STREAM)
    expect(sockets.bind(fd, here(DNS_PORT))).toBe(0)
    return async () => endProcess(one.kernel, slot, 0)
  },
}
test.each(Object.entries(HOLDERS))(
  "a name server whose port %s has gives its sockets back, and the next gateway has it",
  async (_, holds) => {
    const tables = newPage(at)
    const { page, core } = tables
    const letGo = await holds(tables)
    const outside = await Outside.start(page, { core })
    await expect(outside.gateway(namesOnly)).rejects.toThrow(`errno ${NetErrno.ADDRINUSE}`)
    await letGo()
    expect(await outside.gateway(namesOnly)).toBeGreaterThan(0)
    await outside.stop()
  },
)

/** A server of the page, and how a program connects to it. */
async function serving() {
  const { page, beside, core } = newPage(at)
  const outside = await Outside.start(page, { core })
  const listener = await outside.listen(PORT, 8)
  const program = new Client(beside)
  const dial = (): Line => {
    const line = program.open()
    expect(line.connect(here(PORT))).toBe(0)
    return line
  }
  /** Somebody else has the lock for a while. */
  const lock = new LockKeeper(page, KEEPER)
  const keepLock = (): void => {
    lock.take()
    setTimeout(() => lock.drop(), LOCKED_MS)
  }
  return { page, core, outside, listener, dial, keepLock }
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
  setProcessWord(page, outside.slot, P.FileLimit, taken[0]! + 1)
  dial()
  dial()
  await Bun.sleep(30)
  expect(taken.length).toBe(1)
  setProcessWord(page, outside.slot, P.FileLimit, 0)
  await until(() => taken.length === 3)
  await listener.close()
  expect(await over).toBe("Error: errno 8")
  await outside.stop()
})
test("a connection that nobody would hear of is closed, and the listener goes on", async () => {
  const { page, outside, listener, dial } = await serving()
  let taken = 0
  void outside.acceptAll(listener, () => void taken++).catch(ignore)
  const full = isInRust()
    ? spyOn(EventsInRust.prototype, "control").mockReturnValue(-Errno.NOSPC)
    : spyOn(addedTo(comparisonKernel(page)).epolls, "control").mockReturnValue(-Errno.NOSPC)
  const lost = dial()
  await until(() => lost.take() !== -Errno.AGAIN)
  expect(taken).toBe(0)
  full.mockRestore()
  dial()
  await until(() => taken === 1)
  await outside.stop()
})
test("a start that finds no room for its epoll set leaves nothing behind, and neither does a stop", async () => {
  const { page, core } = newPage(at)
  const before = countsOf(page)
  const full = isInRust()
    ? spyOn(EventsInRust.prototype, "epoll").mockReturnValue(-Errno.NFILE)
    : spyOn(addedTo(comparisonKernel(page)).epolls, "create").mockReturnValue(-Errno.NFILE)
  await expect(Outside.start(page, { core })).rejects.toThrow(`errno ${Errno.NFILE}`)
  full.mockRestore()
  expect(countsOf(page)).toEqual(before)
  const outside = await Outside.start(page, { core })
  expect(countsOf(page)).toEqual({ ...before, processes: 1, files: before.files + 1 })
  expect(epollsIn(page)).toBe(1)
  await outside.stop()
  expect(countsOf(page)).toEqual(before)
  expect(epollsIn(page)).toBe(0)
  expect(auditEpolls(page)).toEqual([])
})
test("a write whose bytes the page sends away while it waits for room is over", async () => {
  const { outside, listener, dial } = await serving()
  const program = dial()
  const connection = await outside.accept(listener)
  const bytes = new Uint8Array(2 * CHUNK)
  const writing = connection.write(bytes)
  await Bun.sleep(10)
  structuredClone(bytes, { transfer: [bytes.buffer] })
  expect(program.take()).toBe(CHUNK)
  await writing
  await outside.stop()
})
type AfterLook = <T>(look: Promise<T>) => Promise<T>
/** The call of a page in Rust takes the lock by itself. */
function afterFree(page: PageOwner, after: AfterLook) {
  const plain = page.whenFree.bind(page)
  return spyOn(page, "whenFree").mockImplementationOnce((change) => after(plain(change)))
}
/** TypeScript needs the lock before its call. */
function afterTaken(page: PageOwner, after: AfterLook) {
  const kernel = comparisonKernel(page)
  const plain = kernel.whenTaken.bind(kernel)
  return spyOn(kernel, "whenTaken").mockImplementationOnce((change) => after(plain(change)))
}
/** Does what wakes this process, and answers when the page has heard of that and sleeps until the next wake. */
async function heardBy(page: PageOwner, slot: number, wake: () => void): Promise<void> {
  const before = page.proc(slot, P.Wake)
  const sleeps = spyOn(Atomics, "waitAsync")
  try {
    wake()
    const now = page.proc(slot, P.Wake)
    expect(now).not.toBe(before)
    const word = PROC_BASE + slot * P.WORDS + P.Wake
    // A look that a timer has begun doesn't count: the wake would still be on its way.
    await until(() => sleeps.mock.calls.some(([, at, seen]) => at === word && Number(seen) === now))
  } finally {
    sleeps.mockRestore()
  }
}
test("whoever found no room asks again when it came before the wait began", async () => {
  const { page, outside, listener, dial } = await serving()
  const program = dial()
  const connection = await outside.accept(listener)
  await connection.write(new Uint8Array(CHUNK))
  const looked = Promise.withResolvers<void>()
  const afterLook = async <T>(look: Promise<T>): Promise<T> => {
    const answer = await look
    // Nothing is left that would wake the write below, if it began to wait now.
    await heardBy(page, outside.slot, () => expect(program.take()).toBe(CHUNK))
    looked.resolve()
    return answer
  }
  const look = isInRust() ? afterFree(page, afterLook) : afterTaken(page, afterLook)
  try {
    let isWritten = false
    const writing = connection.write(byte).then(() => (isWritten = true))
    // It fails here when the look does.
    await Promise.race([looked.promise, writing])
    // The next look at the tables comes with a timer, and none runs out in here.
    for (let turn = 0; turn < MOST_TURNS; turn++) await Promise.resolve()
    expect(isWritten).toBe(true)
    expect(program.take()).toBe(1)
  } finally {
    look.mockRestore()
    await outside.stop()
  }
})
test("page datagrams preserve their length and reject oversized sends", async () => {
  const { page, beside, core } = newPage(at)
  const outside = await Outside.start(page, { core })
  const client = new Client(beside)
  const line = client.open(Domain.INET4, SocketType.DGRAM)
  try {
    const socket = await outside.datagrams(PORT)
    const full = pattern(PAGE_DATAGRAM_BYTES)
    const extra = pattern(PAGE_DATAGRAM_BYTES + 1)
    expect(line.sendTo(full, here(PORT))).toBe(full.length)
    const exact = await outside.receive(socket, extra.length)
    expect(exact.bytes).toEqual(full)
    expect([exact.length, exact.isWhole]).toEqual([full.length, true])
    await outside.send(socket, full, exact)
    expect(line.read(full.length)).toEqual(full)

    expect(line.sendTo(extra, here(PORT))).toBe(extra.length)
    const cut = await outside.receive(socket, extra.length)
    expect(cut.bytes).toEqual(full)
    expect([cut.length, cut.isWhole]).toEqual([extra.length, false])
    await expect(outside.send(socket, extra, cut)).rejects.toMatchObject({
      errno: NetErrno.MSGSIZE,
    })
    expect(line.receiveFrom()).toBe(-Errno.AGAIN)
  } finally {
    client.end()
    await outside.stop()
  }
})

/** Bytes that are different at each place of a step. */
const pattern = (bytes: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length: bytes }, (_, index) => (index * 7 + (index >> 8)) & 0xff)
/**
 * `act` comes after the first step of the next write. With the core in TypeScript a call has the lock for all of it, so there
 * nobody comes in between, and the same with `afterCopy`.
 */
function afterOneStep(core: PageCore | undefined, act: () => void): void {
  if (!core) return
  const { writeStep } = PipesInRust.prototype
  spyOn(PipesInRust.prototype, "writeStep").mockImplementationOnce(function (
    this: PipesInRust,
    ...given
  ) {
    const count = writeStep.apply(this, given)
    act()
    return count
  })
}
/** `act` comes when the next long read has copied its bytes and has not taken them yet. */
function afterCopy(core: PageCore | undefined, act: () => void): void {
  if (!core) return
  const { copied } = PipesInRust.prototype
  spyOn(PipesInRust.prototype, "copied").mockImplementationOnce(function (
    this: PipesInRust,
    ...given
  ) {
    const bytes = copied.apply(this, given)
    act()
    return bytes
  })
}
test.each([1, BYTES_AT_ONCE, BYTES_AT_ONCE + 1, 60_000])(
  "a write of %i bytes to a connection that is closed at the other end is lost, and only the next one says so",
  async (size) => {
    const { outside, listener, dial } = await serving()
    const closed = dial()
    const connection = await outside.accept(listener)
    closed.close()
    await connection.write(new Uint8Array(size))
    await expect(connection.write(byte)).rejects.toThrow(`errno ${Errno.PIPE}`)
    await outside.stop()
  },
)
test("so is a long one when somebody else takes the lock in the middle of it", async () => {
  const { core, outside, listener, dial, keepLock } = await serving()
  const closed = dial()
  const connection = await outside.accept(listener)
  closed.close()
  afterOneStep(core, keepLock)
  await connection.write(new Uint8Array(3 * BYTES_AT_ONCE))
  await expect(connection.write(byte)).rejects.toThrow(`errno ${Errno.PIPE}`)
  await outside.stop()
})
test("a write whose other side closes in the middle of it is over, and only the next one says so", async () => {
  const { core, outside, listener, dial } = await serving()
  const other = dial()
  const connection = await outside.accept(listener)
  afterOneStep(core, () => {
    expect(other.take()).toBe(BYTES_AT_ONCE)
    other.close()
  })
  await connection.write(new Uint8Array(3 * BYTES_AT_ONCE))
  // The core in TypeScript has written all of it by now, so it is there unread, and that is a reset.
  if (!core) other.close()
  const errno = core ? Errno.PIPE : NetErrno.CONNRESET
  await expect(connection.write(byte)).rejects.toThrow(`errno ${errno}`)
  await outside.stop()
})
test("a reset in the middle of a write leaves what had come before it, and is told after that", async () => {
  const { core, outside, listener, dial } = await serving()
  const early = pattern(500)
  const other = dial()
  const connection = await outside.accept(listener)
  const answers = (): void => {
    expect(other.write(early)).toBe(early.length)
    other.reset()
  }
  afterOneStep(core, answers)
  const sent = await connection.send(new Uint8Array(3 * BYTES_AT_ONCE))
  expect(sent).toBe(core ? BYTES_AT_ONCE : 3 * BYTES_AT_ONCE)
  if (!core) answers()
  expect(await connection.read()).toEqual(early)
  await expect(connection.read()).rejects.toThrow(`errno ${NetErrno.CONNRESET}`)
  await outside.stop()
})
test("bytes come once and in their order when somebody else takes the lock in the middle of a call", async () => {
  const { core, outside, listener, dial, keepLock } = await serving()
  const other = dial()
  const connection = await outside.accept(listener)
  const bytes = pattern(3 * BYTES_AT_ONCE)
  let times = 0
  const takeLock = (): void => {
    times++
    keepLock()
  }
  afterOneStep(core, takeLock)
  await connection.write(bytes)
  expect(other.read()).toEqual(bytes)

  expect(other.write(bytes)).toBe(bytes.length)
  afterCopy(core, takeLock)
  const parts: Uint8Array[] = []
  for (let count = 0; count < bytes.length; count += parts.at(-1)!.length)
    parts.push((await connection.read())!)
  expect(new Uint8Array(Buffer.concat(parts))).toEqual(bytes)
  expect(times).toBe(core ? 2 : 0)
  await outside.stop()
})
test("a call that Rust can't go on with says first what it has moved", async () => {
  const { page, core, outside, listener, dial } = await serving()
  dial()
  const connection = await outside.accept(listener)
  afterOneStep(core, () => new ProcessCalls(page).close(outside.slot, connection.fd))
  const sent = await connection.send(new Uint8Array(3 * BYTES_AT_ONCE))
  expect(sent).toBe(core ? BYTES_AT_ONCE : 3 * BYTES_AT_ONCE)
  await outside.stop()
})
test("the next connection says nothing of the reset of the one before it", async () => {
  const { outside, listener, dial } = await serving()
  const reset = dial()
  const first = await outside.accept(listener)
  // With the core in Rust, the page asks once more after so many.
  expect(reset.write(new Uint8Array(BYTES_AT_ONCE))).toBe(BYTES_AT_ONCE)
  reset.reset()
  expect((await first.read())?.length).toBe(BYTES_AT_ONCE)
  await first.close()
  const whole = dial()
  const next = await outside.accept(listener)
  expect(next.fd).toBe(first.fd)
  expect(whole.write(byte)).toBe(1)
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
