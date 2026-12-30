/** Messages with open files, as a service of the page sends and receives them: it waits, it closes, and nothing that it holds is lost. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { ENOTSUP } from "../../../core/control/errno.ts"
import { Message as Flag } from "../../../kernel/abi/socket-wire.ts"
import { MessagesInRust } from "../../../kernel/sockets/messages-in-rust.ts"
import { type Connection, Outside, SocketError } from "../../../kernel/sockets/outside.ts"
import { Errno, PAGE_OWNER, WOULD_BLOCK } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { isInRust } from "../core/files.ts"
import { unix } from "../core/socket-steps.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { ProcessCalls } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { Client, here, newPage } from "./clients.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())

const at = kernelLayout({ pages: 64 })
const PORT = 80
const NAME = unix("\0service")
const ROOM = 65_536
const FLAGS = Flag.DONTWAIT | Flag.NOSIGNAL
/** Long enough for whatever would come. */
const MOMENT_MS = 20
/** Where `recvmsg` puts how many files came. */
const COUNT = 4
const byte = (value: number): Uint8Array<ArrayBuffer> => Uint8Array.of(value)
const refusal = (errno: number): SocketError => new SocketError(errno)

const ends: (() => unknown)[] = []
afterEach(async () => {
  for (const end of ends.splice(0).toReversed()) await end()
})
async function world() {
  const { page, beside, core } = newPage(at)
  const outside = await Outside.start(page, { core })
  ends.push(() => outside.stop())
  const pipe = (slot = outside.slot): readonly [number, number] => new ProcessCalls(page).pipe(slot)
  /** Whether somebody can still write into a pipe that this process reads. */
  const hasWriter = (fd: number, slot = outside.slot): boolean => {
    const came = core!.pipesOf(slot).read(fd, 1, 0)
    if (typeof came !== "number") throw new Error("somebody has written")
    return came !== 0
  }
  return { page, core, outside, pipe, hasWriter, client: new Client(beside) }
}
/** A connection for which the kind of socket doesn't matter. */
async function met() {
  const all = await world()
  const listener = await all.outside.listen(PORT, 1)
  const line = all.client.open()
  expect(line.connect(here(PORT))).toBe(0)
  return { ...all, line, connection: await all.outside.accept(listener) }
}
/** The same over a Unix socket, which can take files along. */
async function local() {
  const all = await world()
  const { client, core, outside } = all
  const listener = await outside.listenAt(1, (socket) => {
    const errno = core!.make(outside.slot, ({ runtime_net }) => {
      core!.bytes.set(NAME, core!.path)
      return runtime_net.bind(socket.fd, core!.path, NAME.length)
    })
    expect(errno).toBe(0)
    return Promise.resolve()
  })
  const line = all.client.open(Domain.UNIX)
  expect(line.connect(NAME)).toBe(0)
  /** Sends the only end of a pipe that can be written to. The answer says whether anybody has it. */
  const handOver = (): (() => boolean) => {
    const program = client.beside.programIn(client.slot)
    const [reads, writes] = all.pipe(client.slot)
    const file = new Uint8Array(Int32Array.of(writes).buffer)
    expect(client.calls.call("sendmsg", line.fd, byte(1), FLAGS, null, file)).toBe(0)
    expect(program.close(writes)).toBe(0)
    return () => all.hasWriter(reads, client.slot)
  }
  return { ...all, line, handOver, connection: await outside.accept(listener) }
}
const isWaiting = (work: Promise<unknown>): Promise<boolean> =>
  Promise.race([work.then(() => false), Bun.sleep(MOMENT_MS).then(() => true)])
async function filled(connection: Connection): Promise<void> {
  for (let sent = 0; sent < ROOM;) sent += await connection.send(new Uint8Array(ROOM - sent))
}

test("a receive waits for bytes, and tells the end", async () => {
  const { connection, line } = await met()
  const waiting = connection.receive(ROOM, 4)
  expect(await isWaiting(waiting)).toBe(true)
  expect(line.write(byte(1))).toBe(1)
  expect(await waiting).toEqual({ bytes: byte(1), files: [], isTruncated: false })
  expect(line.finish()).toBe(0)
  expect(await connection.receive(ROOM, 4)).toMatchObject({ bytes: new Uint8Array(0), files: [] })
})
test("closing a connection ends a receive that waits", async () => {
  const { connection } = await met()
  const waiting = connection.receive(ROOM, 4).catch((error: unknown) => error)
  expect(await isWaiting(waiting)).toBe(true)
  await connection.close()
  expect(await waiting).toEqual(refusal(Errno.BADF))
})
test.skipIf(isInRust())("the core in TypeScript takes no files", async () => {
  const { connection, line } = await met()
  expect(await connection.send(byte(1), [connection.fd]).catch(String)).toBe(
    String(refusal(ENOTSUP)),
  )
  expect(line.read()).toBe(-Errno.AGAIN)
})

testInRust("a send that waits names the same files again, once there is room", async () => {
  const { connection, line } = await met()
  await filled(connection)
  const asked: (readonly number[])[] = []
  let answer = WOULD_BLOCK
  const spy = spyOn(MessagesInRust.prototype, "send").mockImplementation((_fd, _bytes, files) => {
    asked.push(files)
    return answer
  })
  ends.push(() => spy.mockRestore())
  const sending = connection.send(byte(1), [7, 8])
  expect(await isWaiting(sending)).toBe(true)
  // The core wakes the page only for a wait that it knows of, so a byte does it here.
  answer = 1
  expect(line.write(byte(1))).toBe(1)
  expect(await sending).toBe(1)
  // Older news may have made it ask more than once before.
  expect(asked.length).toBeGreaterThan(1)
  expect(asked.every((files) => files[0] === 7 && files[1] === 8 && files.length === 2)).toBe(true)
})
testInRust("closing a connection ends a send that waits, and it asks no more", async () => {
  const { connection } = await met()
  const spy = spyOn(MessagesInRust.prototype, "send").mockReturnValue(WOULD_BLOCK)
  ends.push(() => spy.mockRestore())
  const sending = connection.send(byte(1), [7]).catch((error: unknown) => error)
  expect(await isWaiting(sending)).toBe(true)
  const asked = spy.mock.calls.length
  await connection.close()
  expect(await sending).toEqual(refusal(Errno.BADF))
  expect(spy).toHaveBeenCalledTimes(asked)
})
testInRust("a message that was taken just before the close still brings its file", async () => {
  const { connection, handOver, outside } = await local()
  const isHeld = handOver()
  const [came] = await Promise.all([connection.receive(1, 1), connection.close()])
  expect([came.bytes, came.files.length]).toEqual([byte(1), 1])
  expect(isHeld()).toBe(true)
  await outside.closeFiles(came.files)
  expect(isHeld()).toBe(false)
})
testInRust(
  "a message that was taken just before the end arrives, and its file is closed",
  async () => {
    const { connection, handOver, outside, page } = await local()
    const isHeld = handOver()
    const [came] = await Promise.all([connection.receive(1, 1), outside.stop()])
    expect([came.bytes, came.files.length]).toEqual([byte(1), 1])
    expect(isHeld()).toBe(false)
    const close = spyOn(page, "close")
    ends.push(() => close.mockRestore())
    await outside.closeFiles(came.files)
    expect(close).not.toHaveBeenCalled()
  },
)
testInRust("files are closed as soon as somebody else gives the lock back", async () => {
  const { hasWriter, outside, page, pipe } = await world()
  const pipes = [pipe(), pipe()]
  const memory = page.words.buffer as SharedArrayBuffer
  const keeper = new LockKeeper({ memory, at }, PAGE_OWNER + 3)
  keeper.take()
  const closing = outside.closeFiles(pipes.map(([, to]) => to))
  expect(await isWaiting(closing)).toBe(true)
  keeper.drop()
  await closing
  expect(pipes.map(([from]) => hasWriter(from))).toEqual([false, false])
})
testInRust("files that nobody wants are closed, each once", async () => {
  const { hasWriter, outside, page, pipe } = await world()
  const pipes = [pipe(), pipe()]
  expect(pipes.map(([from]) => hasWriter(from))).toEqual([true, true])
  await outside.closeFiles(pipes.map(([, to]) => to))
  expect(pipes.map(([from]) => hasWriter(from))).toEqual([false, false])
  const close = spyOn(page, "close")
  ends.push(() => close.mockRestore())
  await outside.stop()
  close.mockClear()
  // Another process may have the row by now.
  await outside.closeFiles(pipes.map(([from]) => from))
  expect(close).not.toHaveBeenCalled()
})

testInRust("a send with a file waits for room, and the file goes once", async () => {
  const { client, connection, hasWriter, line, outside, pipe } = await local()
  const [from, to] = pipe()
  await filled(connection)
  const sending = connection.send(byte(1), [to])
  expect(await isWaiting(sending)).toBe(true)
  for (let left = ROOM; left > 0;) left -= line.take(left)
  expect(await sending).toBe(1)
  await outside.closeFiles([to])
  expect(hasWriter(from)).toBe(true)
  expect(client.calls.call("recvmsg", line.fd, 1, FLAGS, null, 4)).toBe(0)
  expect(client.calls.word(COUNT)).toBe(1)
  client.end()
  expect(hasWriter(from)).toBe(false)
})
testInRust("a file of a program wakes a receive, and belongs to the page", async () => {
  const { client, connection, hasWriter, line, outside, pipe } = await local()
  const [from, to] = pipe()
  const receive = async (): Promise<number> => (await connection.receive(ROOM, 1)).files[0]!
  await connection.send(byte(1), [to])
  await outside.closeFiles([to])
  expect(client.calls.call("recvmsg", line.fd, 1, FLAGS, null, 1)).toBe(0)
  const file = client.calls.result(4, 1)
  const waiting = receive()
  expect(await isWaiting(waiting)).toBe(true)
  expect(client.calls.call("sendmsg", line.fd, byte(1), FLAGS, null, file)).toBe(0)
  const own = await waiting
  client.end()
  expect(hasWriter(from)).toBe(true)
  await outside.closeFiles([own])
  expect(hasWriter(from)).toBe(false)
})
