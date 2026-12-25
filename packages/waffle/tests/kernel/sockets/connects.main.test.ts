/** Connections to other computers, from a program's `connect` to their end: as the program and as the page see them. */
import { afterEach, expect, test } from "bun:test"
import {
  NetConnectError,
  type NetConnect,
  type NetOutboundStream,
} from "../../../browser/net/outbound.ts"
import { EHOSTUNREACH, ETIMEDOUT } from "../../../core/control/errno.js"
import { addedTo } from "../../../kernel/core-install.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"
import {
  Access,
  Ctl,
  Domain,
  Errno,
  EpollBit,
  F,
  Kernel,
  kernelLayout,
  NetErrno,
  newAddress,
  P,
  PAGE_OWNER,
  Ready,
  SharedStore,
  Shut,
  SocketType,
} from "../core.ts"

const PORT = 443
const HOST = Uint8Array.of(203, 0, 113, 20)
const at = kernelLayout({ pages: 64 })
const running: Outside[] = []
afterEach(async () => {
  for (const outside of running.splice(0)) await outside.stop()
})

/** Another computer. The test says when it is reached, and sees what is done with the connection. */
class Peer {
  readonly opening = Promise.withResolvers<NetOutboundStream>()
  signal: AbortSignal | undefined
  readonly heard: string[] = []
  private readonly text = new TextDecoder()
  speak: ReadableStreamDefaultController<Uint8Array> | undefined
  readonly stream: NetOutboundStream = {
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => void (this.speak = controller),
      cancel: () => void this.heard.push("cancelled"),
    }),
    writable: new WritableStream<Uint8Array>({
      write: (bytes) => void this.heard.push(this.text.decode(bytes)),
      close: () => void this.heard.push("closed"),
      abort: () => void this.heard.push("aborted"),
    }),
    remote: { address: HOST.join("."), family: "IPv4", port: PORT },
  }
  readonly connect: NetConnect = (_, signal) => {
    this.signal = signal
    return this.opening.promise
  }
}
/** A program with a socket that has begun to connect. */
async function begun() {
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const [page, one] = [new Kernel(memory, at, PAGE_OWNER), new Kernel(memory, at, 0)]
  const { sockets, epolls } = addedTo(one)
  const outside = await Outside.start(page, { core: pageCore(page, modules) })
  running.push(outside)
  const peer = new Peer()
  const program = one.createHost(0)
  one.setProc(program, P.Gateway, await outside.gateway({ connect: peer.connect }))
  const fd = sockets.open(program, Domain.INET4, SocketType.STREAM, true, true)
  const file = one.file(program, fd)
  const to = { ...newAddress(), port: PORT, isLocal: false, host: HOST }
  expect(sockets.connect(program, file, to, true)).toBe(-NetErrno.INPROGRESS)
  await until(() => peer.signal !== undefined)
  const buffer = new Uint8Array(64)
  return {
    one,
    outside,
    peer,
    program,
    sockets,
    file,
    fd,
    epolls,
    read: () => sockets.read(program, file, false, buffer, false),
    write: (text: string) => sockets.write(program, file, false, new TextEncoder().encode(text)),
    text: (count: number) => new TextDecoder().decode(buffer.slice(0, count)),
    state: () => sockets.readiness(file, Access.Read | Access.Write),
  }
}
async function until(isSo: () => boolean): Promise<void> {
  for (let tries = 0; !isSo(); tries++) {
    if (tries === 2000) throw new Error("it never came")
    await Bun.sleep(5)
  }
}

const CODES = [
  ["ECONNREFUSED", NetErrno.CONNREFUSED],
  ["ENETUNREACH", NetErrno.NETUNREACH],
  ["EHOSTUNREACH", EHOSTUNREACH],
  ["ETIMEDOUT", ETIMEDOUT],
] as const
for (const [code, errno] of CODES)
  test(`a connect that fails with ${code} wakes the program, which hears why once`, async () => {
    const { one, peer, program, sockets, file, fd, epolls, read, write, state } = await begun()
    const epoll = epolls.create(program, true)
    epolls.control(program, epoll, Ctl.ADD, fd, Ready.Out | EpollBit.ET, fd, 0)
    // Until then there is nothing to read, and nothing can be written.
    expect([read(), write("early"), state()]).toEqual([-Errno.AGAIN, -Errno.AGAIN, 0])
    const events: number[] = []
    const look = (): number =>
      epolls.wait(program, epoll, 8, false, (_, seen) => void events.push(seen), false)
    look()
    expect(events).toEqual([])
    peer.opening.reject(new NetConnectError(code, "the reason is not for the program"))
    await until(() => (state() & Ready.Err) !== 0)
    look()
    expect(events.length).toBe(1)
    expect(state()).toBe(Ready.In | Ready.Out | Ready.Err | Ready.Hup)
    expect(sockets.takeError(one.fileWord(file, F.Target))).toBe(errno)
    expect([write("late"), read()]).toEqual([-Errno.PIPE, 0])
  })

test("a program that closes its socket while it connects ends the attempt, and a late stream is let go", async () => {
  const { one, peer, program, fd } = await begun()
  expect(peer.signal?.aborted).toBe(false)
  one.close(program, fd)
  await until(() => peer.signal?.aborted === true)
  peer.opening.resolve(peer.stream)
  await until(() => peer.heard.length === 2)
  expect(peer.heard.toSorted()).toEqual(["aborted", "cancelled"])
})

test("bytes and ends go both ways", async () => {
  const { peer, sockets, file, read, write, text } = await begun()
  peer.opening.resolve(peer.stream)
  await until(() => write("question") === 8)
  await until(() => peer.heard.length === 1)
  sockets.shutdown(file, Shut.WRITE)
  await until(() => peer.heard.length === 2)
  expect(peer.heard).toEqual(["question", "closed"])
  peer.speak?.enqueue(new TextEncoder().encode("answer"))
  let count = -1
  await until(() => (count = read()) >= 0)
  expect(text(count)).toBe("answer")
  peer.speak?.close()
  await until(() => (count = read()) >= 0)
  expect(count).toBe(0)
})

test("a page that gives up its connections breaks them for both sides", async () => {
  const { outside, peer, read, write } = await begun()
  peer.opening.resolve(peer.stream)
  await until(() => write("hello") === 5)
  await until(() => peer.heard.length === 1)
  await outside.stop()
  await until(() => peer.heard.length === 3)
  expect(peer.heard.toSorted()).toEqual(["aborted", "cancelled", "hello"])
  await until(() => read() !== -Errno.AGAIN)
  expect(write("more")).toBe(-Errno.PIPE)
})

const PIECE = new Uint8Array(65_536)
/** Far more than any socket holds. */
const MOST = 32 * 1024 * 1024
/** Sums what `take` answers until nothing has moved for a while. */
async function settled(take: () => number): Promise<number> {
  let [all, still] = [0, 0]
  while (still < 40 && all < MOST) {
    const now = take()
    still = now > 0 ? 0 : still + 1
    all += now
    await Bun.sleep(5)
  }
  return all
}

test("a program that reads nothing holds up the other computer", async () => {
  const { peer, read } = await begun()
  let [given, seen] = [0, 0]
  const readable = new ReadableStream<Uint8Array>(
    {
      async pull(to) {
        // Other work gets its turn, also when nothing holds this up.
        await Bun.sleep(0)
        given += PIECE.length
        to.enqueue(PIECE.slice())
        if (given >= MOST) to.close()
      },
    },
    { highWaterMark: 0 },
  )
  peer.opening.resolve({ ...peer.stream, readable })
  await until(() => given > 0)
  await settled(() => {
    const more = given - seen
    seen = given
    return more
  })
  expect(given).toBeLessThan(MOST)
  const before = given
  // And it goes on when the program reads.
  await until(() => {
    while (read() > 0);
    return given > before
  })
})

test("another computer that takes nothing holds up the program", async () => {
  const { peer, sockets, program, file } = await begun()
  const go = Promise.withResolvers<void>()
  let taken = 0
  const writable = new WritableStream<Uint8Array>({
    write: (bytes) => go.promise.then(() => void (taken += bytes.length)),
  })
  peer.opening.resolve({ ...peer.stream, writable })
  const write = (): number => Math.max(0, sockets.write(program, file, false, PIECE))
  let first = 0
  await until(() => (first = write()) > 0)
  const sent = first + (await settled(write))
  expect(sent).toBeLessThan(MOST)
  go.resolve()
  await until(() => taken === sent)
  expect(write()).toBeGreaterThan(0)
})
