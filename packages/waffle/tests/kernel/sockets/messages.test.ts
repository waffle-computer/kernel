/** The page's end of a Unix socket, over which bytes and open files go in one message. The other end is a program with the calls of its libc. */
import { afterAll, expect, spyOn, test } from "bun:test"
import { Message as Flag } from "../../../kernel/abi/socket-wire.ts"
import { BYTES_AT_ONCE, type PageCalls } from "../../../kernel/core/page.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { Step } from "../../../kernel/core/shared-numbers.ts"
import type { Message } from "../../../kernel/sockets/messages.ts"
import { MessagesInRust } from "../../../kernel/sockets/messages-in-rust.ts"
import { Errno, G, PAGE_OWNER, WOULD_BLOCK } from "../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { LockTaken, unlessTaken } from "../../../kernel/tables/lock.ts"
import { Domain, NetErrno, SocketType } from "../../../kernel/tables/sockets.ts"
import { Head } from "../../../kernel/tables/store.ts"
import type { Kernel } from "../core.ts"
import { isInRust } from "../core/files.ts"
import { unix } from "../core/socket-steps.ts"
import { LockKeeper } from "../lock-keeper.ts"
import type { Someone } from "../page/beside.ts"
import { createHost } from "../processes.ts"
import { chooseForFile } from "../scene.ts"
import { Client, newPage } from "./clients.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())

const at = kernelLayout({ pages: 64 })
const NAME = unix("\0service")
/** What one direction of a connection holds. */
const ROOM = 65_536
/** Too many for the kernel, which takes 253. */
const TOO_MANY = 2000
/** A message of the program that takes several steps, and that its calls have room for. */
const LONG = 20_000
const PATTERN = 251
const FLAGS = Flag.DONTWAIT | Flag.NOSIGNAL
/** Where `recvmsg` puts what it answers, in the order of its arguments. */
const Told = { BYTES: 0, FILES: 1, LENGTH: 2, FLAGS: 3, COUNT: 4 } as const

const patterned = (size: number, first = 0): Uint8Array<ArrayBuffer> =>
  new Uint8Array(size).map((_, index) => (first + index) % PATTERN)
const byte = (value: number): Uint8Array<ArrayBuffer> => Uint8Array.of(value)
const listOf = (files: readonly number[]): Uint8Array =>
  new Uint8Array(Int32Array.from(files).buffer)
type Pipe = readonly [read: number, write: number]
type FlagCalls = PageCalls & {
  readonly runtime_proc: { fd_cloexec(fd: number, mode: number): number }
}
/** The mode of `fd_cloexec` that only asks. */
const ASK = 2

function pipeOf(kernel: Kernel, slot: number): Pipe {
  const made = kernel.pipe(slot, false)
  if (typeof made === "number") throw new Error(`no pipe: ${made}`)
  return made
}

/** Both ends of one connection. */
class Meeting {
  private readonly made = newPage(at)
  readonly slot = createHost(this.made.page, PAGE_OWNER)
  readonly core = this.made.core!
  readonly messages = new MessagesInRust(this.core, this.slot)
  private readonly pipes = new PipesInRust(this.core, this.slot)
  readonly client = new Client(this.made.beside)
  readonly line = this.client.open(Domain.UNIX)
  readonly fd = this.accepted()

  private accepted(): number {
    const { core } = this
    const listener = this.net((net) => net.socket(Domain.UNIX, SocketType.STREAM, 0, core.answer))
    this.net((net) => {
      core.bytes.set(NAME, core.path)
      return net.bind(listener, core.path, NAME.length)
    })
    this.net((net) => net.listen(listener, 1))
    expect(this.line.connect(NAME)).toBe(0)
    return this.net((net) => net.accept4(listener, 0, 0, 0, core.answer))
  }
  private net(call: (net: PageCalls["runtime_net"]) => number): number {
    const { core } = this
    expect(core.make(this.slot, ({ runtime_net }) => call(runtime_net))).toBe(0)
    return core.view.getInt32(core.answer, true)
  }

  // The page

  /** Somebody else who can have the lock. */
  keeper(): LockKeeper {
    return new LockKeeper({ memory: this.memory, at }, PAGE_OWNER + 3)
  }
  private get memory(): SharedArrayBuffer {
    return this.made.page.words.buffer as SharedArrayBuffer
  }
  /** The next call of the page that gives the lock back looks after the terminals then, in JavaScript and before it goes on. */
  leaveNote(): void {
    Atomics.store(new Int32Array(this.memory), G.Notes, 1)
  }
  /** Whether files that nobody has any more still take up room. */
  get isAnyDying(): boolean {
    return new Int32Array(this.memory, at.base * Int32Array.BYTES_PER_ELEMENT)[Head.DYING] !== 0
  }
  /** A message that has to be there. */
  received(most = ROOM, room = 0): Message {
    const came = this.messages.receive(this.fd, most, room)
    if (typeof came === "number") throw new Error(`no message: ${came}`)
    return came
  }
  /** A pipe of the page. */
  pipe(): Pipe {
    return pipeOf(this.made.page, this.slot)
  }
  close(...files: readonly number[]): void {
    for (const fd of files) expect(this.made.page.close(this.slot, fd)).toBe(0)
  }
  /** What is in a pipe of the page now, 0 when nobody can write any more, or `WOULD_BLOCK` when somebody can. */
  read(fd: number): Uint8Array | number | undefined {
    return this.pipes.read(fd, ROOM, Step.LATE)
  }
  /** The same for a pipe of the program, which would wait. */
  readOfProgram(fd: number): Uint8Array | number | undefined {
    return new PipesInRust(this.core, this.client.slot).read(fd, ROOM, Step.LATE)
  }

  closesAtExec(fd: number): boolean {
    const { core, slot } = this
    return core.make(slot, (calls) => (calls as FlagCalls).runtime_proc.fd_cloexec(fd, ASK)) === 1
  }

  // The program

  pipeOfProgram(): Pipe {
    return pipeOf(this.made.beside.world.kernel, this.client.slot)
  }
  get program(): Someone {
    return this.made.beside.programIn(this.client.slot)
  }
  say(bytes: Uint8Array, files: readonly number[]): number {
    const { calls } = this.client
    const errno = calls.call("sendmsg", this.line.fd, bytes, FLAGS, null, listOf(files))
    return errno < 0 ? errno : calls.word()
  }
  hear(most: number, room: number): Message {
    const { calls } = this.client
    expect(calls.call("recvmsg", this.line.fd, most, FLAGS, null, room)).toBe(0)
    const files = calls.result(calls.word(Told.COUNT) * 4, Told.FILES)
    return {
      bytes: calls.result(calls.word(Told.LENGTH), Told.BYTES),
      files: Array.from(new Int32Array(files.buffer)),
      isTruncated: (calls.word(Told.FLAGS) & Flag.CTRUNC) !== 0,
    }
  }
}
const plain = (bytes: Uint8Array<ArrayBuffer>): Message => ({
  bytes,
  files: [],
  isTruncated: false,
})

// Bytes alone

testInRust("bytes come as far as there is room for them, and then the end", () => {
  const meeting = new Meeting()
  const { fd, line, messages } = meeting
  expect(messages.receive(fd, ROOM, 1)).toBe(-Errno.AGAIN)
  expect(line.write(patterned(10))).toBe(10)
  expect(meeting.received(4)).toEqual(plain(patterned(4)))
  expect(meeting.received()).toEqual(plain(patterned(6, 4)))
  expect(line.finish()).toBe(0)
  expect(meeting.received()).toEqual(plain(new Uint8Array(0)))
})
testInRust("all that a connection holds comes at once, and no more than was asked for", () => {
  const meeting = new Meeting()
  const all = patterned(ROOM)
  expect(meeting.line.write(all)).toBe(ROOM)
  expect(meeting.received().bytes).toEqual(all)
  expect(meeting.line.write(all)).toBe(ROOM)
  const most = BYTES_AT_ONCE + 1
  expect(meeting.received(most).bytes).toEqual(all.slice(0, most))
  expect(meeting.received().bytes).toEqual(all.slice(most))
})
testInRust("an error behind the bytes is there for the next call", () => {
  const meeting = new Meeting()
  const { fd, line, messages } = meeting
  // The first step is full, so the call makes another one, which finds only the error.
  expect(line.write(patterned(BYTES_AT_ONCE))).toBe(BYTES_AT_ONCE)
  expect(messages.send(fd, byte(1), [])).toBe(1)
  // It has not read that byte.
  expect(line.close()).toBe(0)
  expect(meeting.received().bytes).toEqual(patterned(BYTES_AT_ONCE))
  expect(messages.receive(fd, ROOM, 0)).toBe(-NetErrno.CONNRESET)
  expect(meeting.received()).toEqual(plain(new Uint8Array(0)))
})
testInRust("what has come counts when somebody else has the lock at the next step", () => {
  const meeting = new Meeting()
  const all = patterned(ROOM)
  expect(meeting.line.write(all)).toBe(ROOM)
  const rust = meeting.core.needed
  const { whole } = rust
  const keeper = meeting.keeper()
  let steps = 0
  const spy = spyOn(rust, "whole").mockImplementation((work) => {
    if (++steps === 2) keeper.take()
    return whole.call(rust, work) as ReturnType<typeof work>
  })
  const { bytes } = meeting.received()
  spy.mockRestore()
  keeper.drop()
  expect(steps).toBe(2)
  expect(bytes).toEqual(all.slice(0, BYTES_AT_ONCE))
  expect(meeting.received().bytes).toEqual(all.slice(BYTES_AT_ONCE))
})
testInRust("nothing is taken when somebody else has the lock at the first step", () => {
  const meeting = new Meeting()
  const [from] = meeting.pipeOfProgram()
  expect(meeting.say(byte(1), [from])).toBe(1)
  const keeper = meeting.keeper()
  keeper.take()
  expect(() => meeting.received(ROOM, 1)).toThrow(LockTaken)
  keeper.drop()
  const { bytes, files } = meeting.received(ROOM, 1)
  expect([bytes, files.length]).toEqual([byte(1), 1])
})
testInRust("a receive of no bytes is refused, because it would look like the end", () => {
  const meeting = new Meeting()
  const [from] = meeting.pipeOfProgram()
  expect(meeting.say(byte(1), [from])).toBe(1)
  expect(meeting.messages.receive(meeting.fd, 0, 1)).toBe(-Errno.INVAL)
  expect(meeting.received(1, 1).files.length).toBe(1)
})
testInRust("a send says how much has found room, and a short one goes whole or waits", () => {
  const { fd, line, messages } = new Meeting()
  const long = patterned(BYTES_AT_ONCE)
  expect(messages.send(fd, patterned(ROOM), [])).toBe(BYTES_AT_ONCE)
  for (let sent = BYTES_AT_ONCE; sent < ROOM; sent += BYTES_AT_ONCE)
    expect(messages.send(fd, long, [])).toBe(BYTES_AT_ONCE)
  expect(messages.send(fd, long, [])).toBe(WOULD_BLOCK)
  expect(line.take(10)).toBe(10)
  expect(messages.send(fd, patterned(11), [])).toBe(WOULD_BLOCK)
  expect(messages.send(fd, long, [])).toBe(10)
})
testInRust("no bytes, or more files than any message has, are refused before anything goes", () => {
  const { fd, line, messages } = new Meeting()
  expect(messages.send(fd, new Uint8Array(0), [fd])).toBe(-Errno.INVAL)
  const many = Array.from({ length: TOO_MANY }, () => fd)
  expect(messages.send(fd, byte(1), many)).toBe(-Errno.INVAL)
  expect(line.read()).toBe(-Errno.AGAIN)
})

// Files. A pipe tells who still has its other end: whoever reads finds the end once nobody can write any more.

testInRust("files of the page come in their order with the bytes, and outlive its own", () => {
  const meeting = new Meeting()
  const { fd, messages, program } = meeting
  const [first, second] = [meeting.pipe(), meeting.pipe()]
  expect(messages.send(fd, patterned(3), [second[1], first[1]])).toBe(3)
  meeting.close(first[1], second[1])
  const { bytes, files, isTruncated } = meeting.hear(10, 4)
  expect([bytes, files.length, isTruncated]).toEqual([patterned(3), 2, false])
  expect(program.writeTo(files[0]!, byte(2))).toBe(1)
  expect(program.writeTo(files[1]!, byte(1))).toBe(1)
  expect([meeting.read(first[0]), meeting.read(second[0])]).toEqual([byte(1), byte(2)])
  for (const file of files) expect(program.close(file)).toBe(0)
  expect([meeting.read(first[0]), meeting.read(second[0])]).toEqual([0, 0])
})
testInRust("the page's own descriptor stays open after a send", () => {
  const meeting = new Meeting()
  const { fd, messages, program } = meeting
  const [from, to] = meeting.pipe()
  expect(messages.send(fd, byte(1), [to])).toBe(1)
  const [file] = meeting.hear(1, 1).files
  expect(program.close(file!)).toBe(0)
  expect(meeting.read(from)).toBe(WOULD_BLOCK)
  meeting.close(to)
  expect(meeting.read(from)).toBe(0)
})
testInRust("files of a program come to the page message by message, also when it has ended", () => {
  const meeting = new Meeting()
  const [from, to] = meeting.pipeOfProgram()
  expect(meeting.program.writeTo(to, patterned(5))).toBe(5)
  expect(meeting.say(byte(1), [from])).toBe(1)
  expect(meeting.say(byte(2), [to])).toBe(1)
  meeting.client.end()
  const [one, other] = [meeting.received(ROOM, 4), meeting.received(ROOM, 4)]
  expect([one.bytes, other.bytes]).toEqual([byte(1), byte(2)])
  expect([one.files.length, other.files.length]).toEqual([1, 1])
  expect(meeting.closesAtExec(one.files[0]!)).toBe(true)
  expect(meeting.read(one.files[0]!)).toEqual(patterned(5))
  expect(meeting.read(one.files[0]!)).toBe(WOULD_BLOCK)
  meeting.close(other.files[0]!)
  expect(meeting.read(one.files[0]!)).toBe(0)
})
testInRust("a file without a name comes with its contents", () => {
  const meeting = new Meeting()
  const { core, program, slot } = meeting
  expect(program.write("/note", patterned(5))).toBe(5)
  const file = program.open("/note")
  expect(meeting.say(byte(1), [file])).toBe(1)
  expect([program.close(file), program.unlink("/note")]).toEqual([0, 0])
  const [own] = meeting.received(1, 1).files
  const contents = new Uint8Array(10)
  expect(core.read(slot, own!, contents, 0)).toBe(5)
  expect(contents.slice(0, 5)).toEqual(patterned(5))
})
testInRust("files that find no room are closed, and the page hears of it", () => {
  for (const room of [0, 1]) {
    const meeting = new Meeting()
    const pipes = [meeting.pipe(), meeting.pipe()]
    const writers = pipes.map(([, to]) => to)
    expect(meeting.messages.send(meeting.fd, byte(1), writers)).toBe(1)
    meeting.close(...writers)
    const { files } = meeting.hear(1, 2)
    // Now only the message has them.
    expect(meeting.say(byte(1), files)).toBe(1)
    for (const file of files) expect(meeting.program.close(file)).toBe(0)
    const came = meeting.received(ROOM, room)
    expect([came.bytes, came.files.length, came.isTruncated]).toEqual([byte(1), room, true])
    const left = pipes.map(([from]) => meeting.read(from))
    expect(left).toEqual([room === 0 ? 0 : WOULD_BLOCK, 0])
  }
})
testInRust(
  "a receive ends behind the first message with files, and bytes before it come along",
  () => {
    const meeting = new Meeting()
    const [from] = meeting.pipeOfProgram()
    expect(meeting.say(byte(1), [])).toBe(1)
    expect(meeting.say(byte(2), [from])).toBe(1)
    expect(meeting.say(byte(3), [])).toBe(1)
    const first = meeting.received(ROOM, 4)
    expect([first.bytes, first.files.length]).toEqual([Uint8Array.of(1, 2), 1])
    expect(meeting.received(ROOM, 4)).toEqual(plain(byte(3)))
  },
)
testInRust("a short message with files comes whole, also across the edge of a step", () => {
  // The last one lies across the edge of the third step.
  for (const before of [8000, BYTES_AT_ONCE - 1, 2 * BYTES_AT_ONCE + 8000]) {
    const meeting = new Meeting()
    const [reads, writes] = meeting.pipeOfProgram()
    const all = patterned(before + 1000)
    expect(meeting.line.write(all.subarray(0, before))).toBe(before)
    expect(meeting.say(all.subarray(before), [writes])).toBe(1000)
    expect(meeting.line.write(byte(1))).toBe(1)
    const { bytes, files } = meeting.received(ROOM, 4)
    expect([bytes.length, files.length]).toEqual([all.length, 1])
    expect(bytes).toEqual(all)
    expect(meeting.program.close(writes)).toBe(0)
    expect(meeting.readOfProgram(reads)).toBe(WOULD_BLOCK)
    meeting.close(files[0]!)
    expect(meeting.readOfProgram(reads)).toBe(0)
    expect(meeting.received(ROOM, 4)).toEqual(plain(byte(1)))
  }
})
testInRust("files that come in a later step belong to the message, in their order", () => {
  const meeting = new Meeting()
  const [first, second] = [meeting.pipeOfProgram(), meeting.pipeOfProgram()]
  expect(meeting.line.write(patterned(BYTES_AT_ONCE))).toBe(BYTES_AT_ONCE)
  expect(meeting.say(byte(9), [first[0], second[0], first[1]])).toBe(1)
  expect(meeting.program.writeTo(first[1], byte(1))).toBe(1)
  expect(meeting.program.writeTo(second[1], byte(2))).toBe(1)
  const { bytes, files, isTruncated } = meeting.received(ROOM, 2)
  expect(bytes.length).toBe(BYTES_AT_ONCE + 1)
  expect([bytes.at(-1), files.length, isTruncated]).toEqual([9, 2, true])
  expect(files.map((file) => meeting.read(file))).toEqual([byte(1), byte(2)])
})
testInRust("of a message that no step can hold, the files come with the first part", () => {
  const meeting = new Meeting()
  const [from] = meeting.pipeOfProgram()
  const all = patterned(1000 + LONG)
  expect(meeting.line.write(all.subarray(0, 1000))).toBe(1000)
  expect(meeting.say(all.subarray(1000), [from])).toBe(LONG)
  const first = meeting.received(ROOM, 1)
  expect([first.bytes.length, first.files.length]).toEqual([1000 + BYTES_AT_ONCE, 1])
  const rest = meeting.received(ROOM, 1)
  expect(rest).toEqual(plain(all.slice(1000 + BYTES_AT_ONCE)))
})
testInRust("a receive that asks for less than the message still brings its files", () => {
  const meeting = new Meeting()
  const [from] = meeting.pipeOfProgram()
  expect(meeting.line.write(patterned(8000))).toBe(8000)
  expect(meeting.say(patterned(1000), [from])).toBe(1000)
  const first = meeting.received(8500, 1)
  expect([first.bytes.length, first.files.length]).toEqual([8500, 1])
  expect(meeting.received(ROOM, 1)).toEqual(plain(patterned(1000).slice(500)))
})
testInRust("a file without a name is gone at once when there is no room for it", () => {
  const meeting = new Meeting()
  const { program } = meeting
  expect(program.write("/note", patterned(5))).toBe(5)
  const file = program.open("/note")
  expect(meeting.say(byte(1), [file])).toBe(1)
  expect([program.close(file), program.unlink("/note")]).toEqual([0, 0])
  expect(meeting.received(ROOM, 0)).toEqual({ bytes: byte(1), files: [], isTruncated: true })
  expect(meeting.isAnyDying).toBe(false)
})
testInRust("without memory for a copy nothing is lost, and no later call writes over it", () => {
  const meeting = new Meeting()
  const [from] = meeting.pipeOfProgram()
  expect(meeting.say(patterned(5), [from])).toBe(5)
  const spy = spyOn(Uint8Array.prototype, "slice").mockImplementationOnce(() => {
    throw new RangeError("Out of memory")
  })
  const { bytes, files } = meeting.received(ROOM, 1)
  spy.mockRestore()
  expect(files.length).toBe(1)
  expect(meeting.line.write(byte(7))).toBe(1)
  expect(meeting.received()).toEqual(plain(byte(7)))
  expect(Array.from(bytes)).toEqual(Array.from(patterned(5)))
})
testInRust("the files of a long message come once, and all of its bytes come", () => {
  const meeting = new Meeting()
  const [from] = meeting.pipeOfProgram()
  const all = patterned(LONG)
  expect(meeting.say(all, [from])).toBe(LONG)
  const parts: Message[] = []
  for (let count = 0; count < LONG; count += parts.at(-1)!.bytes.length)
    parts.push(meeting.received(ROOM, 4))
  expect(Buffer.concat(parts.map(({ bytes }) => bytes)).equals(all)).toBe(true)
  expect(parts.map(({ files }) => files.length)).toEqual(parts.map((_, index) => (index ? 0 : 1)))
})
testInRust("without room nothing goes, and with a little the files go with the first bytes", () => {
  const meeting = new Meeting()
  const { fd, line, messages } = meeting
  const [from, to] = meeting.pipe()
  for (let sent = 0; sent < ROOM; sent += BYTES_AT_ONCE)
    expect(messages.send(fd, patterned(BYTES_AT_ONCE), [])).toBe(BYTES_AT_ONCE)
  expect(messages.send(fd, byte(7), [to])).toBe(WOULD_BLOCK)
  expect(line.take(10)).toBe(10)
  expect(messages.send(fd, patterned(BYTES_AT_ONCE), [to])).toBe(10)
  meeting.close(to)
  const files: number[] = []
  for (let left = ROOM; left > 0;) {
    const came = meeting.hear(Math.min(left, BYTES_AT_ONCE), 4)
    files.push(...came.files)
    left -= came.bytes.length
  }
  expect(files.length).toBe(1)
  expect(meeting.read(from)).toBe(WOULD_BLOCK)
  expect(meeting.program.close(files[0]!)).toBe(0)
  expect(meeting.read(from)).toBe(0)
})
testInRust(
  "a send that finds the lock taken behind its first part has sent that part, once",
  () => {
    const meeting = new Meeting()
    const { core, fd, messages } = meeting
    const [from, to] = meeting.pipe()
    const [part, rest] = [5000, 1000]
    const before = ROOM - part
    const all = patterned(before + part + rest)
    for (let sent = 0; sent < before;)
      sent += messages.send(fd, all.subarray(sent, Math.min(before, sent + BYTES_AT_ONCE)), [])

    const rust = core.needed
    const { whole } = rust
    const keeper = meeting.keeper()
    const spy = spyOn(rust, "whole").mockImplementationOnce((work) => {
      keeper.take()
      return whole.call(rust, work) as ReturnType<typeof work>
    })
    meeting.leaveNote()
    const first = unlessTaken(() => messages.send(fd, all.subarray(before), [to]))
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    keeper.drop()

    const came: Message[] = [meeting.hear(BYTES_AT_ONCE, 4)]
    // Whoever hears that the lock was taken makes the whole call again, as the connections of a page do.
    const gone = first?.answer ?? 0
    const files = gone === 0 ? [to] : []
    expect(messages.send(fd, all.subarray(before + gone), files)).toBe(part + rest - gone)
    meeting.close(to, fd)
    do came.push(meeting.hear(BYTES_AT_ONCE, 4))
    while (came.at(-1)!.bytes.length > 0)
    expect(Buffer.concat(came.map(({ bytes }) => bytes)).equals(all)).toBe(true)
    const received = came.flatMap((message) => message.files)
    expect([gone, received.length]).toEqual([part, 1])
    expect(meeting.read(from)).toBe(WOULD_BLOCK)
    expect(meeting.program.close(received[0]!)).toBe(0)
    expect(meeting.read(from)).toBe(0)
  },
)
testInRust("with a descriptor that isn't open nothing goes, and the connection stays good", () => {
  const meeting = new Meeting()
  const { fd, line, messages } = meeting
  const [from, to] = meeting.pipe()
  expect(messages.send(fd, byte(1), [to, -1])).toBe(-Errno.BADF)
  expect(line.read()).toBe(-Errno.AGAIN)
  meeting.close(to)
  expect(meeting.read(from)).toBe(0)
  expect(messages.send(fd, byte(2), [from])).toBe(1)
  expect(meeting.hear(1, 1).bytes).toEqual(byte(2))
})
testInRust("files that nobody has received are closed with either end", () => {
  const meeting = new Meeting()
  const { fd, line, messages } = meeting
  const [from, to] = meeting.pipe()
  expect(messages.send(fd, byte(1), [to])).toBe(1)
  meeting.close(to)
  expect(meeting.read(from)).toBe(WOULD_BLOCK)
  expect(line.close()).toBe(0)
  expect(meeting.read(from)).toBe(0)

  const next = new Meeting()
  const [reads, writes] = next.pipeOfProgram()
  expect(next.say(byte(1), [writes])).toBe(1)
  expect(next.program.close(writes)).toBe(0)
  next.close(next.fd)
  expect(next.program.readFrom(reads, new Uint8Array(1))).toBe(0)
})
testInRust("files for a program that has closed its end stay with the page alone", () => {
  const meeting = new Meeting()
  const { fd, line, messages } = meeting
  const [from, to] = meeting.pipe()
  expect(line.close()).toBe(0)
  messages.send(fd, byte(1), [to])
  expect(messages.send(fd, byte(1), [to])).toBe(-Errno.PIPE)
  expect(meeting.read(from)).toBe(WOULD_BLOCK)
  meeting.close(to)
  expect(meeting.read(from)).toBe(0)
})
