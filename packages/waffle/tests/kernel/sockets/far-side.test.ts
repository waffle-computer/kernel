/**
 * What becomes of a connection to another computer when that computer takes nothing, or nothing more, and the program may have
 * ended.
 */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { countsOf } from "../audit/counts.ts"
import { socketWord } from "../audit/sockets.ts"
import { afterAll, afterEach, expect, jest, test } from "bun:test"
import type { NetConnect, NetOutboundStream } from "../../../browser/net/outbound.ts"
import { MOST_STALL_MS, STEP } from "../../../kernel/sockets/far-side.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import { inet } from "../core/socket-steps.ts"
import { kernelLayout } from "../../../kernel/tables/memory.ts"
import { Errno, I as Pipe, PIPE_BASE, PIPE_BUF, PIPE_BYTES } from "../../../kernel/tables/layout.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import { nextTurn } from "../../../kernel/tables/sleep.ts"
import { NetErrno } from "../../../kernel/tables/sockets.ts"
import { Client, type Line, newPage } from "./clients.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const PORT = 443
const HOST = [203, 0, 113, 20] as const
const FAR = inet(PORT, HOST)
const REMOTE = { address: HOST.join("."), family: "IPv4", port: PORT } as const
/** In place of the ten seconds. */
const LIMIT_MS = 200
/** As much as goes out in one piece. */
const LARGE = 4 * STEP
/** Longer than anybody needs to notice that a program is gone, and then the limit. */
const LONG_MS = 1_500
/** Close to the most that the page can hold. */
const MANY = 480
const ONE = new Uint8Array(1)
/** As much as one call sends or reads, so that no error is lost behind a part that went. */
const PIECE = new Uint8Array(STEP)
/** Several times what a connection holds. */
const MUCH = 32 * STEP
/** No two pieces of it are the same, so one that comes twice is noticed. */
const ANSWER = Uint8Array.from(
  { length: MUCH / 2 + 1 },
  (_, place) => (place * 31) ^ (place >> 8) ^ (place >> 16),
)
/** At least so often the page looks by itself whether there is room for a piece that waits. */
const LOOK_MS = 250
/** So much longer than the limit a connection in which nothing moves is over. */
const OVER_MS = 2 * LOOK_MS
/** Too little for the kernel to wake the page. */
const LITTLE = 512
/** For a test in which nobody is given up. */
const NO_LIMIT_MS = 600_000
const PAGE = ANSWER.subarray(0, STEP)
const RESET = new Error("the connection was reset")
const at = kernelLayout({ pages: 64 })
const running: Outside[] = []
afterEach(async () => {
  jest.useRealTimers()
  for (const outside of running.splice(0)) await outside.stop()
})

interface Given {
  take(): void
  refuse(why: Error): void
}
/** Another computer. It takes a piece, and then the end, only when the test lets it. */
class Far {
  signal: AbortSignal | undefined
  /** Aborted when nobody wants it to take anything any more. */
  taking: AbortSignal | undefined
  got = 0
  isClosed = false
  /** The page's code hears that the connection is given up in three ways. */
  isCancelled = false
  isAborted = false
  private readonly waiting: Given[] = []
  speak: ReadableStreamDefaultController<Uint8Array> | undefined

  readonly stream: NetOutboundStream = {
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => void (this.speak = controller),
      cancel: () => void (this.isCancelled = true),
    }),
    writable: new WritableStream<Uint8Array>({
      start: ({ signal }) => {
        this.taking = signal
        signal.addEventListener("abort", () => (this.isAborted = true))
      },
      write: (bytes) => this.later(() => (this.got += bytes.length)),
      close: () => this.later(() => (this.isClosed = true)),
    }),
    remote: REMOTE,
  }
  readonly connect: NetConnect = async (_, signal) => {
    this.signal = signal
    return this.stream
  }
  private later(work: () => void): Promise<void> {
    return new Promise((resolve, refuse) => {
      const take = (): void => {
        work()
        resolve()
      }
      this.waiting.push({ take, refuse })
    })
  }
  /** Whether there was something to take. */
  take(): boolean {
    const next = this.waiting.shift()
    next?.take()
    return next !== undefined
  }
  /** It takes nothing more, and the page has heard that. What it may have answered before is still on its way. */
  async refuse(): Promise<void> {
    this.waiting.shift()!.refuse(RESET)
    await nextTurn()
  }
  /** The last that it said, and what is behind that. */
  answer(bytes: Uint8Array): void {
    this.speak!.enqueue(bytes)
    this.speak!.error(RESET)
  }
  get isWaiting(): boolean {
    return this.waiting.length > 0
  }
  /** In all ways that there are. */
  get isGivenUp(): boolean {
    return this.isCancelled && this.isAborted && this.signal!.aborted
  }
  /** The same for one that has refused something. Nobody can abort what it takes, because it takes nothing. */
  get isLeft(): boolean {
    return this.isCancelled && this.signal!.aborted
  }
}

/** It needs no timer, so it also works while the clock stands still. */
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await nextTurn()
}
async function world(mostStall = LIMIT_MS) {
  const { page, beside, core } = newPage(at)
  const outside = await Outside.start(page, { mostStall, core })
  running.push(outside)

  /** A program whose connections all go to `connect`. */
  const program = async (connect: NetConnect) => {
    const gateway = await outside.gateway({ connect })
    const client = new Client(beside, gateway)
    const end = async (): Promise<void> => {
      client.end()
      // As the page does after a command.
      await outside.closeGateway(gateway)
    }
    return { client, socket: () => client.open(), end }
  }
  // Who asks is there before anybody counts.
  const { kernel } = beside.world
  const held = () => {
    const { files, pipes } = countsOf(kernel)
    return { files, pipes }
  }
  return { beside, outside, program, held }
}
/** A program that has sent `count` bytes to a computer which hasn't taken any. */
async function stalled(count: number, mostStall?: number) {
  const { beside, outside, program, held } = await world(mostStall)
  const before = held()
  const far = new Far()
  const { client, socket, end } = await program(far.connect)
  const line = socket()
  await until(() => line.connect(FAR) === 0)
  /** How many bytes wait in the program's socket. */
  const waiting = (): number => {
    const { kernel } = beside.world
    const row = PIPE_BASE + (socketWord(kernel, client.slot, line.fd, Socket.In) - 1) * Pipe.WORDS
    return kernel.words[row + Pipe.Head]! - kernel.words[row + Pipe.Tail]!
  }
  // The first pieces make room for the last ones.
  let left = count
  await until(() => {
    left -= Math.max(0, line.write(new Uint8Array(left)))
    return left === 0
  })
  await until(() => far.isWaiting)
  return { outside, far, line, waiting, end, before, held }
}
/** The same with the ten seconds, and with a clock that stands still but for `pass`. */
function timed(count: number) {
  jest.useFakeTimers()
  return stalled(count, MOST_STALL_MS)
}
/** So much time goes by, and whoever waits for a part of it gets a turn. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= LOOK_MS) {
    jest.advanceTimersByTime(Math.min(left, LOOK_MS))
    await nextTurn()
  }
}
/** Sends on and on while so much time goes by. */
async function sendFor(line: Line, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= LOOK_MS) {
    line.write(PIECE)
    await pass(Math.min(left, LOOK_MS))
  }
}
/** Takes `bytes` that are there, and sends one. */
function readPart(line: Line, bytes: number): void {
  expect(line.take(bytes)).toBe(bytes)
  expect(line.write(ONE)).toBe(1)
}
/** All that comes, and how it ends: 0 at an end, or a negative errno. */
async function readOut(line: Line): Promise<[bytes: Uint8Array, end: number]> {
  const parts: Uint8Array[] = []
  const over = (end: number): [Uint8Array, number] => [new Uint8Array(Buffer.concat(parts)), end]
  for (;;) {
    const got = line.read(PIECE.length)
    if (got === -Errno.AGAIN) {
      await nextTurn()
      continue
    }
    if (typeof got === "number") return over(got)
    if (got.length === 0) return over(0)
    parts.push(got)
  }
}
/** Sends on and on, and answers the first errno. */
async function failure(line: Line): Promise<number> {
  for (;;) {
    const sent = line.write(PIECE)
    if (sent < 0 && sent !== -Errno.AGAIN) return sent
    await nextTurn()
  }
}
const isBack =
  ({ before, held }: Pick<Awaited<ReturnType<typeof stalled>>, "before" | "held">) =>
  (): boolean =>
    JSON.stringify(held()) === JSON.stringify(before)

test("a computer that takes nothing of what a program has left behind is given up", async () => {
  const all = await stalled(3 * STEP)
  await all.end()
  expect(all.held().pipes).toBeGreaterThan(all.before.pipes)
  await until(isBack(all))
  await until(() => all.far.isGivenUp)
  expect(all.far.got).toBe(0)
})
test("one that takes a piece now and then gets all of them, however long that is", async () => {
  const all = await stalled(STEP)
  // It waits in the kernel until the first piece is taken.
  expect(all.line.write(new Uint8Array(STEP))).toBe(STEP)
  await all.end()
  // Both pieces and the end, which together last longer than the limit.
  for (let taken = 0; taken < 3; taken++) {
    await until(() => all.far.isWaiting)
    await Bun.sleep(LIMIT_MS / 2)
    all.far.take()
  }
  await until(isBack(all))
  expect(all.far).toMatchObject({ got: 2 * STEP, isClosed: true })
})
test("a large piece gets more time, because nobody sees how much of it is taken already", async () => {
  const all = await stalled(LARGE)
  await all.end()
  await Bun.sleep(2 * LIMIT_MS)
  expect(all.far.isGivenUp).toBe(false)
  all.far.take()
  expect(all.far.got).toBe(LARGE)
  await until(() => all.far.take())
  await until(isBack(all))
  expect(all.far.isClosed).toBe(true)
})
test("a program that is there waits as long as it likes", async () => {
  const { far, line } = await stalled(STEP)
  await Bun.sleep(LONG_MS)
  expect([far.isCancelled, far.isAborted, far.signal!.aborted]).toEqual([false, false, false])
  far.take()
  far.speak!.enqueue(Uint8Array.of(42))
  const heard = await line.heard()
  expect([far.got, heard]).toEqual([STEP, Uint8Array.of(42)])
})
test("a program that has sent its end, and ends later, is noticed too", async () => {
  const all = await stalled(STEP)
  all.line.finish()
  // The page has heard of that end, and there is no other one to read.
  await Bun.sleep(LIMIT_MS)
  expect(all.held().pipes).toBeGreaterThan(all.before.pipes)
  await all.end()
  await until(isBack(all))
  await until(() => all.far.isGivenUp)
})
test("a computer that takes all bytes and never the end is given up", async () => {
  const all = await stalled(STEP)
  await all.end()
  all.far.take()
  await until(isBack(all))
  expect(all.far).toMatchObject({ got: STEP, isClosed: false, isGivenUp: true })
})
test("the kernel gets its rows back when the page's `connect` never answers and ignores its signal", async () => {
  const { program, held } = await world()
  const before = held()
  const signals: AbortSignal[] = []
  const { socket, end } = await program((_, signal) => {
    signals.push(signal)
    return new Promise(() => {})
  })
  const [closes, ends] = [socket(), socket()]
  for (const line of [closes, ends]) expect(line.connect(FAR)).toBe(-NetErrno.INPROGRESS)
  await until(() => signals.length === 2)
  closes.close()
  await until(() => signals.some(({ aborted }) => aborted))
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, false])
  await end()
  await until(isBack({ before, held }))
  expect(signals[1]!.aborted).toBe(true)
})
test("the end of the network gives all connections up at once, whatever they wait for", async () => {
  const { outside, program } = await world()
  const [stalls, idles] = [new Far(), new Far()]
  let opening: AbortSignal | undefined
  const never: NetConnect = (_, signal) => {
    opening = signal
    return new Promise(() => {})
  }
  for (const far of [stalls, idles]) {
    const line = (await program(far.connect)).socket()
    await line.connected(FAR)
    if (far === stalls) line.write(new Uint8Array(STEP))
  }
  ;(await program(never)).socket().connect(FAR)
  await until(() => opening !== undefined && stalls.isWaiting)
  const over = outside.stop()
  expect([opening!, stalls.signal!, idles.signal!].map(({ aborted }) => aborted)).toEqual([
    true,
    true,
    true,
  ])
  await over
  await until(() => stalls.isGivenUp && idles.isGivenUp)
})
test("hundreds of connections that one program has left behind give everything back", async () => {
  const { program, held } = await world()
  const before = held()
  const all: Far[] = []
  const { socket, end } = await program((target, signal) => {
    const far = new Far()
    all.push(far)
    return far.connect(target, signal)
  })
  for (let made = 0; made < MANY; made++) {
    const line = socket()
    await line.connected(FAR)
    expect(line.write(ONE)).toBe(1)
    await until(() => all[made]!.isWaiting)
    expect(line.write(ONE)).toBe(1)
  }
  expect(held().pipes).toBeGreaterThanOrEqual(before.pipes + 2 * MANY)
  await end()
  await until(isBack({ before, held }))
  await until(() => all.every(({ isGivenUp }) => isGivenUp))
  // The next program has as much room as this one had.
  const next = await program(new Far().connect)
  const line = next.socket()
  await line.connected(FAR)
  expect(line.write(ONE)).toBe(1)
  await next.end()
})
test("a thread leaves through the way of its process", async () => {
  const { beside, program } = await world()
  let asked = 0
  const { client } = await program(() => {
    asked++
    return new Promise(() => {})
  })
  const { kernel } = beside.world
  const { slot, pid } = client.task
  const tid = beside.world.programs.spawnThread(slot, 0, 0)
  expect(tid).toBeGreaterThan(0)
  const thread = makeTask(kernel.threadOf(slot, tid), pid, slot)
  const dial = (who: Client): number => who.open().connect(FAR)
  const second = new Client(beside, 0, thread)
  expect([client, second].map(dial)).toEqual([-NetErrno.INPROGRESS, -NetErrno.INPROGRESS])
  await until(() => asked === 2)
})
test("a program whose bytes are refused gets the whole answer, and hears of the reset only then, and once", async () => {
  const { far, line } = await stalled(STEP, NO_LIMIT_MS)
  await far.refuse()
  // The answer isn't there yet. Until it is, what the program goes on sending is lost.
  let sent = 0
  await until(() => (sent += Math.max(0, line.write(PIECE))) > MUCH)
  expect(line.read()).toBe(-Errno.AGAIN)
  far.answer(ANSWER)
  expect(await readOut(line)).toEqual([ANSWER, -NetErrno.CONNRESET])
  expect([line.take(), line.write(ONE), line.takeError()]).toEqual([0, -Errno.PIPE, 0])
})
test("one that writes first hears of the reset there, and the answer is still to be read", async () => {
  const { far, line } = await stalled(STEP, NO_LIMIT_MS)
  await far.refuse()
  far.answer(PAGE)
  expect(await failure(line)).toBe(-NetErrno.CONNRESET)
  expect(line.write(ONE)).toBe(-Errno.PIPE)
  expect(await readOut(line)).toEqual([PAGE, 0])
})
test("a computer that refuses only the end of what a program sends is heard too", async () => {
  const { far, line } = await stalled(STEP, NO_LIMIT_MS)
  line.finish()
  far.take()
  await until(() => far.isWaiting)
  await far.refuse()
  far.answer(ANSWER)
  expect(await readOut(line)).toEqual([ANSWER, -NetErrno.CONNRESET])
})
test("an answer that had its end before the reset has it for the program, which hears of the reset when it writes", async () => {
  const { far, line } = await stalled(STEP, NO_LIMIT_MS)
  far.speak!.enqueue(PAGE)
  far.speak!.close()
  expect(await readOut(line)).toEqual([PAGE, 0])
  await far.refuse()
  expect(await failure(line)).toBe(-Errno.PIPE)
  expect(line.take()).toBe(0)
})
test("one whose answer ends well gets the end after it, and hears that nobody takes anything when it writes", async () => {
  const { far, line } = await stalled(STEP, NO_LIMIT_MS)
  await far.refuse()
  far.speak!.enqueue(PAGE)
  far.speak!.close()
  expect(await readOut(line)).toEqual([PAGE, 0])
  expect(await failure(line)).toBe(-Errno.PIPE)
  expect(line.take()).toBe(0)
})
test("an answer that has found room may be read as late as the program likes", async () => {
  const { far, line } = await timed(STEP)
  await far.refuse()
  far.answer(PAGE)
  await pass(3 * MOST_STALL_MS)
  expect(await readOut(line)).toEqual([PAGE, -NetErrno.CONNRESET])
})
test("an answer that breaks off while a write is under way leaves no timer", async () => {
  const { outside, far, line } = await timed(STEP)
  // As soon as the page gives the write up, it fails, and that is no refusal.
  far.taking!.addEventListener("abort", () => void far.refuse())
  far.speak!.error(RESET)
  expect(await readOut(line)).toEqual([new Uint8Array(0), -NetErrno.CONNRESET])
  // A stream that has broken off hears of no `cancel` any more.
  await until(() => far.isAborted && far.signal!.aborted)
  await outside.stop()
  await nextTurn()
  expect(jest.getTimerCount()).toBe(0)
})
test("as long as nothing was refused, an answer without room waits as long as the program likes", async () => {
  const { far, line, waiting } = await timed(STEP)
  far.answer(ANSWER)
  await until(() => waiting() === PIPE_BYTES)
  await pass(3 * MOST_STALL_MS)
  expect(await readOut(line)).toEqual([ANSWER, -NetErrno.CONNRESET])
})
test("one that takes little of a long piece each ten seconds gets all of it", async () => {
  const { far, line, waiting } = await timed(STEP)
  await far.refuse()
  far.answer(ANSWER)
  await until(() => waiting() === PIPE_BYTES)
  for (let times = 0; times < 4; times++) {
    readPart(line, LITTLE)
    await pass(MOST_STALL_MS)
    expect([waiting(), far.signal!.aborted]).toEqual([PIPE_BYTES, false])
  }
  expect(await readOut(line)).toEqual([ANSWER.subarray(4 * LITTLE), -NetErrno.CONNRESET])
})
test("a read just before the ten seconds are over still counts", async () => {
  const { far, line, waiting } = await timed(STEP)
  await far.refuse()
  far.answer(ANSWER)
  await until(() => waiting() === PIPE_BYTES)
  await pass(MOST_STALL_MS - 50)
  expect(line.take(LITTLE)).toBe(LITTLE)
  await pass(MOST_STALL_MS)
  expect(await readOut(line)).toEqual([ANSWER.subarray(LITTLE), -NetErrno.CONNRESET])
})
// The kernel takes a piece of up to `PIPE_BUF` bytes only as a whole.
test.each([
  { taken: PIPE_BUF, comes: "comes" },
  { taken: PIPE_BUF - 4, comes: "is lost" },
])("a short last piece $comes when the program takes $taken bytes in ten seconds", async (row) => {
  const { far, line, waiting } = await timed(STEP)
  const answer = ANSWER.subarray(0, PIPE_BYTES + PIPE_BUF)
  const isLost = row.taken < PIPE_BUF
  await far.refuse()
  far.speak!.enqueue(answer)
  await until(() => waiting() === PIPE_BYTES)
  for (let times = 0; times < 4; times++) {
    await pass(MOST_STALL_MS / 5)
    readPart(line, row.taken / 4)
  }
  await pass(MOST_STALL_MS / 5 + OVER_MS)
  expect(far.signal!.aborted).toBe(isLost)
  if (!isLost) far.speak!.error(RESET)
  const rest = answer.subarray(row.taken, isLost ? PIPE_BYTES : answer.length)
  expect(await readOut(line)).toEqual([rest, -NetErrno.CONNRESET])
})
test("bytes that come from the other computer count too, when there is no room for them yet", async () => {
  const { far, line, waiting } = await timed(STEP)
  await far.refuse()
  far.speak!.enqueue(ANSWER.subarray(0, PIPE_BYTES))
  await until(() => waiting() === PIPE_BYTES)
  await pass(MOST_STALL_MS)
  far.answer(PAGE)
  await pass(MOST_STALL_MS)
  const all = new Uint8Array(Buffer.concat([ANSWER.subarray(0, PIPE_BYTES), PAGE]))
  expect(await readOut(line)).toEqual([all, -NetErrno.CONNRESET])
})
test("one that waits for the reset before it reads hears of it, and what had no room is lost", async () => {
  const { far, line, waiting } = await timed(STEP)
  line.finish()
  far.take()
  await until(() => far.isWaiting)
  await far.refuse()
  far.answer(ANSWER)
  await until(() => waiting() === PIPE_BYTES)
  const watch = line.watch(0)
  await pass(MOST_STALL_MS)
  expect([watch.look(), far.signal!.aborted]).toEqual([[], false])
  await pass(OVER_MS)
  await until(() => watch.look().length > 0)
  expect(watch.look()).toEqual([Ready.Err | Ready.Hup])
  expect(await readOut(line)).toEqual([ANSWER.subarray(0, PIPE_BYTES), -NetErrno.CONNRESET])
  expect(far.signal!.aborted).toBe(true)
})
test("one that only reads hears of the reset when the other computer says nothing more", async () => {
  const { far, line } = await timed(STEP)
  await far.refuse()
  await pass(MOST_STALL_MS)
  expect([line.read(), far.isLeft]).toEqual([-Errno.AGAIN, false])
  await pass(OVER_MS)
  expect(await readOut(line)).toEqual([new Uint8Array(0), -NetErrno.CONNRESET])
  expect(far.isLeft).toBe(true)
})
test("one that only sends hears of the reset, although it never reads the answer", async () => {
  const { far, line, waiting } = await timed(STEP)
  await far.refuse()
  far.answer(ANSWER)
  await until(() => waiting() === PIPE_BYTES)
  await sendFor(line, MOST_STALL_MS)
  expect(far.signal!.aborted).toBe(false)
  await pass(OVER_MS)
  expect(await failure(line)).toBe(-NetErrno.CONNRESET)
  expect(await readOut(line)).toEqual([ANSWER.subarray(0, PIPE_BYTES), 0])
})
test("one that goes on sending gets an answer that takes longer than the limit, while more of it comes", async () => {
  const { far, line, waiting } = await timed(STEP)
  await far.refuse()
  for (let pages = 0; pages < 4; pages++) {
    far.speak!.enqueue(PAGE)
    await until(() => waiting() === PAGE.length)
    expect(line.take()).toBe(PAGE.length)
    expect(line.write(PIECE)).toBeGreaterThan(0)
    await pass(MOST_STALL_MS)
    expect([line.read(), far.isLeft]).toEqual([-Errno.AGAIN, false])
  }
  far.answer(PAGE)
  expect(await readOut(line)).toEqual([PAGE, -NetErrno.CONNRESET])
})
test("one that only sends to a computer which neither takes that nor answers hears of the reset, and of no end", async () => {
  const { far, line } = await timed(STEP)
  far.speak!.enqueue(PAGE)
  await far.refuse()
  await sendFor(line, MOST_STALL_MS)
  expect(far.isLeft).toBe(false)
  // It stops in time, so that it hears of it by reading.
  await pass(OVER_MS)
  expect(await readOut(line)).toEqual([PAGE, -NetErrno.CONNRESET])
  expect(far.isLeft).toBe(true)
})
test("nobody waits for the answer of a program that has closed its socket", async () => {
  const { far, line, before, held } = await stalled(STEP, NO_LIMIT_MS)
  await far.refuse()
  expect(line.write(PIECE)).toBeGreaterThan(0)
  line.close()
  await until(() => far.isLeft && held().pipes === before.pipes)
})
test("a computer that refuses everything and goes on sending is given up when the program ends", async () => {
  const all = await stalled(STEP, NO_LIMIT_MS)
  await all.far.refuse()
  const isOver = isBack(all)
  const sends = (): void => {
    if (!all.far.isCancelled) all.far.speak!.enqueue(PAGE.slice())
  }
  sends()
  expect((await all.line.heard()).length).toBeGreaterThan(0)
  await all.end()
  await until(() => {
    sends()
    return isOver()
  })
  await until(() => all.far.isLeft)
})
