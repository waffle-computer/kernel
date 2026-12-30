/** Connections to other computers, from a program's `connect` to their end: as the program and as the page see them. */
import { afterAll, afterEach, expect, test } from "bun:test"
import {
  NetConnectError,
  type NetConnect,
  type NetOutboundStream,
} from "../../../browser/net/outbound.ts"
import { EHOSTUNREACH, ETIMEDOUT } from "../../../core/control/errno.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { inet } from "../core/socket-steps.ts"
import { EpollBit } from "../../../kernel/tables/events.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { Client, newPage, READ_AND_WRITE } from "./clients.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const PORT = 443
const HOST = [203, 0, 113, 20] as const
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
  const { page, beside, core } = newPage(at)
  const outside = await Outside.start(page, { core })
  running.push(outside)
  const peer = new Peer()
  const program = new Client(beside, await outside.gateway({ connect: peer.connect }))
  const line = program.open()
  expect(line.connect(inet(PORT, HOST))).toBe(-NetErrno.INPROGRESS)
  await until(() => peer.signal !== undefined)
  const all = line.watch(READ_AND_WRITE)
  return {
    outside,
    peer,
    line,
    read: () => line.take(),
    write: (text: string) => line.write(new TextEncoder().encode(text)),
    /** What `poll` says of it. */
    state: () => all.look()[0] ?? 0,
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
    const { peer, line, read, write, state } = await begun()
    const room = line.watch(Ready.Out | EpollBit.ET)
    // Until then there is nothing to read, and nothing can be written.
    expect([read(), write("early"), state()]).toEqual([-Errno.AGAIN, -Errno.AGAIN, 0])
    expect(room.look()).toEqual([])
    peer.opening.reject(new NetConnectError(code, "the reason is not for the program"))
    await until(() => (state() & Ready.Err) !== 0)
    expect(room.look().length).toBe(1)
    expect(state()).toBe(Ready.In | Ready.Out | Ready.Err | Ready.Hup)
    expect(line.takeError()).toBe(errno)
    expect([write("late"), read()]).toEqual([-Errno.PIPE, 0])
  })

test("a program that closes its socket while it connects ends the attempt, and a late stream is let go", async () => {
  const { peer, line } = await begun()
  expect(peer.signal?.aborted).toBe(false)
  line.close()
  await until(() => peer.signal?.aborted === true)
  peer.opening.resolve(peer.stream)
  await until(() => peer.heard.length === 2)
  expect(peer.heard.toSorted()).toEqual(["aborted", "cancelled"])
})

test("bytes and ends go both ways", async () => {
  const { peer, line, write } = await begun()
  peer.opening.resolve(peer.stream)
  await until(() => write("question") === 8)
  await until(() => peer.heard.length === 1)
  line.finish()
  await until(() => peer.heard.length === 2)
  expect(peer.heard).toEqual(["question", "closed"])
  peer.speak?.enqueue(new TextEncoder().encode("answer"))
  expect(new TextDecoder().decode(await line.heard())).toBe("answer")
  peer.speak?.close()
  expect(await line.heard()).toEqual(new Uint8Array())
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
  const { peer, line } = await begun()
  const go = Promise.withResolvers<void>()
  let taken = 0
  const writable = new WritableStream<Uint8Array>({
    write: (bytes) => go.promise.then(() => void (taken += bytes.length)),
  })
  peer.opening.resolve({ ...peer.stream, writable })
  const write = (): number => Math.max(0, line.write(PIECE))
  let first = 0
  await until(() => (first = write()) > 0)
  const sent = first + (await settled(write))
  expect(sent).toBeLessThan(MOST)
  go.resolve()
  await until(() => taken === sent)
  expect(write()).toBeGreaterThan(0)
})
