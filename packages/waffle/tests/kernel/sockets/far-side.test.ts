/** What becomes of a connection to another computer when that computer takes nothing, and the program may have ended. */
import { afterEach, expect, test } from "bun:test"
import type { NetConnect, NetOutboundStream } from "../../../browser/net/outbound.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { STEP } from "../../../kernel/sockets/far-side.ts"
import { Outside } from "../../../kernel/sockets/outside.ts"
import {
  Domain,
  Kernel,
  kernelLayout,
  NetErrno,
  newAddress,
  P,
  PAGE_OWNER,
  SharedStore,
  Shut,
  SocketType,
} from "../core.ts"
import { memoryFor, pageCore } from "../page/api/memory.ts"

const PORT = 443
const HOST = Uint8Array.of(203, 0, 113, 20)
const REMOTE = { address: HOST.join("."), family: "IPv4", port: PORT } as const
/** In place of the ten seconds. */
const LIMIT_MS = 200
/** As much as goes out in one piece. */
const LARGE = 4 * STEP
/** Longer than anybody needs to notice that a program is gone, and then the limit. */
const LONG_MS = 1_500
/** Close to the most that the page can hold. */
const MANY = 480
const at = kernelLayout({ pages: 64 })
const isUnderWay: ReadonlySet<number> = new Set([-NetErrno.INPROGRESS, -NetErrno.ALREADY])
const running: Outside[] = []
afterEach(async () => {
  for (const outside of running.splice(0)) await outside.stop()
})

/** Another computer. It takes a piece, and then the end, only when the test lets it. */
class Far {
  signal: AbortSignal | undefined
  got = 0
  isClosed = false
  /** The page's code hears that the connection is given up in three ways. */
  isCancelled = false
  isAborted = false
  private readonly waiting: (() => void)[] = []
  speak: ReadableStreamDefaultController<Uint8Array> | undefined

  readonly stream: NetOutboundStream = {
    readable: new ReadableStream<Uint8Array>({
      start: (controller) => void (this.speak = controller),
      cancel: () => void (this.isCancelled = true),
    }),
    writable: new WritableStream<Uint8Array>({
      start: ({ signal }) => signal.addEventListener("abort", () => (this.isAborted = true)),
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
    return new Promise((resolve) =>
      this.waiting.push(() => {
        work()
        resolve()
      }),
    )
  }
  /** Whether there was something to take. */
  take(): boolean {
    const next = this.waiting.shift()
    next?.()
    return next !== undefined
  }
  get isWaiting(): boolean {
    return this.waiting.length > 0
  }
  /** In all ways that there are. */
  get isGivenUp(): boolean {
    return this.isCancelled && this.isAborted && this.signal!.aborted
  }
}

async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(1)
}
async function world() {
  const { memory, core: modules } = memoryFor(at)
  SharedStore.format(memory, at, false)
  const [page, one] = [new Kernel(memory, at, PAGE_OWNER), new Kernel(memory, at, 0)]
  const { sockets } = addedTo(one)
  const outside = await Outside.start(page, {
    mostStall: LIMIT_MS,
    core: pageCore(page, modules),
  })
  running.push(outside)
  const to = { ...newAddress(), port: PORT, isLocal: false, host: HOST }

  /** A program whose connections all go to `connect`. */
  const program = async (connect: NetConnect) => {
    const slot = one.createHost(0)
    const gateway = await outside.gateway({ connect })
    one.setProc(slot, P.Gateway, gateway)
    const socket = () => {
      const fd = sockets.open(slot, Domain.INET4, SocketType.STREAM, true, true)
      const file = one.file(slot, fd)
      const dial = (): number => sockets.connect(slot, file, to, true)
      return {
        dial,
        connected: () => until(() => !isUnderWay.has(dial())),
        write: (count: number) => sockets.write(slot, file, false, new Uint8Array(count)),
        read: (into: Uint8Array) => sockets.read(slot, file, false, into, false),
        finish: () => sockets.shutdown(file, Shut.WRITE),
        close: () => one.close(slot, fd),
      }
    }
    const end = async (): Promise<void> => {
      one.end(slot, 0)
      // As the page does after a command.
      await outside.closeGateway(gateway)
    }
    return { socket, end }
  }
  const held = () => {
    const { files, pipes } = one.counts()
    return { files, pipes }
  }
  return { one, outside, program, held }
}
/** A program that has sent `count` bytes to a computer which hasn't taken any. */
async function stalled(count: number) {
  const { outside, program, held } = await world()
  const before = held()
  const far = new Far()
  const { socket, end } = await program(far.connect)
  const line = socket()
  await line.connected()
  // The first pieces make room for the last ones.
  let left = count
  await until(() => {
    left -= Math.max(0, line.write(left))
    return left === 0
  })
  await until(() => far.isWaiting)
  return { outside, far, line, end, before, held }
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
  expect(all.line.write(STEP)).toBe(STEP)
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
  const into = new Uint8Array(1)
  await until(() => line.read(into) === 1)
  expect([far.got, into[0]]).toEqual([STEP, 42])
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
  for (const line of [closes, ends]) expect(line.dial()).toBe(-NetErrno.INPROGRESS)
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
    await line.connected()
    if (far === stalls) line.write(STEP)
  }
  ;(await program(never)).socket().dial()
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
    await line.connected()
    expect(line.write(1)).toBe(1)
    await until(() => all[made]!.isWaiting)
    expect(line.write(1)).toBe(1)
  }
  expect(held().pipes).toBeGreaterThanOrEqual(before.pipes + 2 * MANY)
  await end()
  await until(isBack({ before, held }))
  await until(() => all.every(({ isGivenUp }) => isGivenUp))
  // The next program has as much room as this one had.
  const next = await program(new Far().connect)
  const line = next.socket()
  await line.connected()
  expect(line.write(1)).toBe(1)
  await next.end()
}, 30_000)
test("a thread leaves through the way of its process", async () => {
  const { one, outside } = await world()
  const { sockets } = addedTo(one)
  const slot = one.createHost(0)
  const connect: NetConnect = () => new Promise(() => {})
  one.setProc(slot, P.Gateway, await outside.gateway({ connect }))
  const thread = one.threadOf(slot, one.spawnThread(slot, 0, 0))
  const to = { ...newAddress(), port: PORT, isLocal: false, host: HOST }
  const dial = (who: number): number => {
    const file = one.file(slot, sockets.open(slot, Domain.INET4, SocketType.STREAM, true, true))
    return sockets.connect(who, file, to, true)
  }
  expect([slot, thread].map(dial)).toEqual([-NetErrno.INPROGRESS, -NetErrno.INPROGRESS])
})
