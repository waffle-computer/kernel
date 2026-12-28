/** The streams of a command on real pipes. The test is the program at their other ends. */
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import type { StreamOptions, Streams } from "../../../../../kernel/page/api/streams.ts"
import { openStreams } from "../../../../../kernel/page/api/streams.ts"
import type { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { Kernel, nextTurn } from "../../../core.ts"
import { EventsInRust } from "../../../../../kernel/core/events-in-rust.ts"
import { type OwnPage, openPage } from "./page-process.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const PIPE_BYTES = 65_536
/** So many small pieces fill a turn. A turn of the test can meet two, and the stream has one more ready. */
const MOST_PIECES = 2 * 32 + 1
const TURNS = 50
const NEVER = new Promise<never>(() => {})
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const textOf = (bytes: Uint8Array): string => decoder.decode(bytes)

let page: OwnPage
let process: PageProcess
beforeEach(async () => {
  page = await openPage()
  process = page.process
})
afterEach(() => page.stop())

/** `over` ends the program, which closes its descriptors. */
interface Playing {
  readonly streams: Streams
  readonly carried: Promise<void>
  readonly fds: readonly [stdin: number, stdout: number, stderr: number]
  /** The program ends, and somebody else still has the same descriptors. */
  leave(): void
  end(): Promise<void>
}
async function play(options: StreamOptions, stopped?: Promise<void>): Promise<Playing> {
  const streams = await openStreams(process, options)
  const [stdin, stdout, stderr] = streams.given
  const { promise: over, resolve } = Promise.withResolvers<void>()
  const carried = streams.carry(over, stopped)
  carried.catch(() => {})
  const end = async (): Promise<void> => {
    await streams.handedOver()
    resolve()
  }
  return { streams, carried, fds: [stdin, stdout, stderr], leave: resolve, end }
}
/** A stream that gives these chunks when it is asked, and then ends or has nothing more. */
function scripted(chunks: readonly unknown[], isEnding: boolean) {
  const left = Array.from(chunks)
  const seen = { cancels: 0 }
  const stream = new ReadableStream({
    async pull(controller) {
      if (left.length > 0) controller.enqueue(left.shift())
      else if (isEnding) controller.close()
      else await NEVER
    },
    cancel: () => void seen.cancels++,
  })
  return { stream: stream as ReadableStream<Uint8Array>, seen }
}
/** Counts how often the page asks whether anybody still reads, with whichever core. */
function looksForReaders() {
  const looks = [spyOn(Kernel.prototype, "poll"), spyOn(EventsInRust.prototype, "hasEnded")]
  return {
    count: () => looks.reduce((sum, { mock }) => sum + mock.calls.length, 0),
    stop: () => {
      for (const look of looks) look.mockRestore()
    },
  }
}
/** How much `count` grows between two turns of the test, at most. */
async function mostInATurn(count: () => number): Promise<number> {
  let most = 0
  for (let turn = 0; turn < TURNS; turn++) {
    const before = count()
    await nextTurn()
    most = Math.max(most, count() - before)
  }
  return most
}

// Input

test.each([65_536, 65_537, 69_622, 69_632, 69_633, 135_168, 200_000])(
  "input of %i bytes goes in while the program pauses between sips",
  async (size) => {
    const stdin = Uint8Array.from({ length: size }, (_, at) => at % 251)
    const { fds, carried, end } = await play({ stdin })
    const got: Uint8Array[] = []
    // Ten bytes first, so the last piece meets a pipe with a few bytes free.
    let sip = await process.take(fds[0], 10)
    while (sip) {
      got.push(sip)
      await Bun.sleep(0)
      sip = await process.take(fds[0], 4096)
    }
    expect(Buffer.concat(got).equals(stdin)).toBe(true)
    await end()
    await carried
  },
)
test("a deferred input stays unopened if the program never asks for data", async () => {
  let opened = 0
  const stdin = () => {
    opened++
    return scripted([], true).stream
  }
  const { streams, end, carried } = await play({ stdin })
  await end()
  await carried
  await streams.close()
  expect(opened).toBe(0)
})

test("the first request for input opens one stream for the command", async () => {
  let opened = 0
  const stdin = () => {
    opened++
    return scripted([encoder.encode("abc")], true).stream
  }
  const { streams, end, carried, fds } = await play({ stdin })
  expect(opened).toBe(0)
  expect(textOf((await process.take(fds[0], 1))!)).toBe("a")
  expect(textOf((await process.take(fds[0], 2))!)).toBe("bc")
  expect(await process.take(fds[0], 1)).toBeUndefined()
  await end()
  await carried
  await streams.close()
  expect(opened).toBe(1)
})

test("a stream is read to its end, stays locked and is never cancelled", async () => {
  const { stream, seen } = scripted([encoder.encode("hi")], true)
  const { streams, fds, carried, end } = await play({ stdin: stream })
  expect(textOf((await process.take(fds[0], PIPE_BYTES))!)).toBe("hi")
  expect(await process.take(fds[0], PIPE_BYTES)).toBeUndefined()
  await end()
  await carried
  await streams.close()
  expect(seen.cancels).toBe(0)
  expect(stream.locked).toBe(true)
})
test("a stream that gives something other than bytes is cancelled, and its command fails", async () => {
  const { stream, seen } = scripted(["text"], false)
  const { streams, carried } = await play({ stdin: stream })
  await expect(carried).rejects.toThrow(new TypeError("Command stdin requires byte chunks"))
  await streams.close()
  expect(seen.cancels).toBe(1)
})
test("a stream of a command that never began is cancelled and stays locked", async () => {
  const { stream, seen } = scripted([], false)
  const streams = await openStreams(process, { stdin: stream })
  await streams.handedOver()
  await streams.close()
  expect(seen.cancels).toBe(1)
  expect(stream.locked).toBe(true)
})
test("a source that has nothing but empty chunks leaves the page its turns", async () => {
  let pulls = 0
  const stdin = new ReadableStream<Uint8Array>({
    pull(controller) {
      // Without a turn in between, this would go on for ever.
      if (++pulls > 100_000) throw new Error("no turn came")
      controller.enqueue(new Uint8Array(0))
    },
  })
  const { streams, end } = await play({ stdin })
  const most = await mostInATurn(() => pulls)
  expect(most).toBeGreaterThan(1)
  expect(most).toBeLessThanOrEqual(MOST_PIECES)
  await end()
  await streams.close()
})
test("the source is asked for no more than the program takes", async () => {
  let given = 0
  const stdin = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        given++
        controller.enqueue(new Uint8Array(PIPE_BYTES))
      },
    },
    { highWaterMark: 0 },
  )
  const { fds, streams, end } = await play({ stdin })
  await Bun.sleep(20)
  // One is in the pipe, and one waits for room.
  expect(given).toBe(2)
  await process.take(fds[0], PIPE_BYTES)
  await Bun.sleep(20)
  expect(given).toBe(3)
  await end()
  await streams.close()
})
test("a source hears that nobody reads any more", async () => {
  const { stream, seen } = scripted(
    Array.from({ length: 3 }, () => new Uint8Array(PIPE_BYTES)),
    false,
  )
  const { streams } = await play({ stdin: stream })
  await Bun.sleep(5)
  expect(seen.cancels).toBe(0)
  // The program has closed its input, and goes on.
  await process.close(streams.given[0])
  while (seen.cancels === 0) await Bun.sleep(1)
  await streams.close()
  expect(seen.cancels).toBe(1)
})
test("a source that has nothing to give hears at once that nobody reads any more", async () => {
  const { stream, seen } = scripted([encoder.encode("hi")], false)
  const { streams, fds } = await play({ stdin: stream })
  await process.take(fds[0], PIPE_BYTES)
  await Bun.sleep(5)
  expect(seen.cancels).toBe(0)
  const before = page.counts()
  // The program has closed its input, and goes on.
  await process.close(fds[0])
  while (seen.cancels === 0) await Bun.sleep(1)
  // The page has given its end back too.
  while (page.counts().pipes === before.pipes) await Bun.sleep(1)
  await streams.close()
  expect(seen.cancels).toBe(1)
})
test("a source hears nothing of the next command, which got the same number", async () => {
  let cancels = 0
  let first!: ReadableStreamDefaultController<Uint8Array>
  const start = (controller: typeof first): void => void (first = controller)
  const stdin = new ReadableStream<Uint8Array>({ start, cancel: () => void cancels++ })
  const one = await play({ stdin })
  // It takes its time, so the page has begun to watch who reads.
  await Bun.sleep(20)
  first.close()
  expect(await process.take(one.fds[0], PIPE_BYTES)).toBeUndefined()
  const next = scripted([], false)
  const two = await play({ stdin: next.stream })
  await one.end()
  await one.carried
  await one.streams.close()
  await Bun.sleep(5)
  expect(next.seen.cancels).toBe(0)
  await two.end()
  while (next.seen.cancels === 0) await Bun.sleep(1)
  await two.carried
  await two.streams.close()
  expect([cancels, next.seen.cancels]).toEqual([0, 1])
})

const TAKEN = "Command stdin was transferred or shrunk before the program had all of it"
const BIG = 200_000
const send = (bytes: Uint8Array): void =>
  void structuredClone(bytes, { transfer: [bytes.buffer as ArrayBuffer] })
/** The same buffer, which its owner can make smaller. */
function shrinking(size: number): { bytes: Uint8Array<ArrayBuffer>; shrink(): void } {
  const buffer = new ArrayBuffer(size, { maxByteLength: size })
  return { bytes: new Uint8Array(buffer), shrink: () => buffer.resize(1) }
}
/** Ends when nothing more comes. A command that fails is killed, so nobody waits for the end of its input. */
async function sipAll(fd: number): Promise<void> {
  while (await Promise.race([process.take(fd, 4096), Bun.sleep(20)]));
}
test.each<[string, (bytes: Uint8Array) => StreamOptions["stdin"]]>([
  ["bytes", (bytes) => bytes],
  ["the chunk of a stream", (bytes) => scripted([bytes, encoder.encode("more")], true).stream],
])("%s that the page sends away while they wait for room fail the command", async (_, make) => {
  const bytes = new Uint8Array(BIG)
  const { streams, fds, carried } = await play({ stdin: make(bytes) })
  await Bun.sleep(10)
  send(bytes)
  await sipAll(fds[0])
  await expect(carried).rejects.toThrow(new TypeError(TAKEN))
  await streams.close()
})
test("a chunk of one piece that is sent away while it waits fails the command, and its source is told", async () => {
  const last = new Uint8Array(PIPE_BYTES)
  const { stream, seen } = scripted([new Uint8Array(PIPE_BYTES), last, encoder.encode("x")], true)
  const { streams, fds, carried } = await play({ stdin: stream })
  await Bun.sleep(10)
  send(last)
  await sipAll(fds[0])
  await expect(carried).rejects.toThrow(new TypeError(TAKEN))
  await streams.close()
  expect(seen.cancels).toBe(1)
})
test("input that shrinks while it waits for room fails the command", async () => {
  const { bytes, shrink } = shrinking(BIG)
  const { streams, fds, carried } = await play({ stdin: bytes })
  await Bun.sleep(10)
  shrink()
  await sipAll(fds[0])
  await expect(carried).rejects.toThrow(new TypeError(TAKEN))
  await streams.close()
})
test("input that is sent away before the command begins fails it", async () => {
  for (const make of [
    (bytes: Uint8Array) => bytes,
    (bytes: Uint8Array) => scripted([bytes], true).stream,
  ]) {
    const bytes = encoder.encode("hi")
    const stdin = make(bytes)
    await Bun.sleep(1)
    send(bytes)
    const { streams, carried } = await play({ stdin })
    await expect(carried).rejects.toThrow(new TypeError(TAKEN))
    await streams.close()
  }
})
test("a source may send a chunk away that is in the pipe already", async () => {
  // It fills a turn, so the page waits for the next one between the last piece and the end of the input.
  const chunk = new Uint8Array(4 * PIPE_BYTES)
  const { stream } = scripted([chunk], true)
  const { fds, carried, streams, end } = await play({ stdin: stream })
  let count = 0
  for (let sip = await process.take(fds[0], PIPE_BYTES); sip;) {
    count += sip.length
    if (count === 4 * PIPE_BYTES) send(chunk)
    sip = await process.take(fds[0], PIPE_BYTES)
  }
  expect(count).toBe(4 * PIPE_BYTES)
  await end()
  await carried
  await streams.close()
})
test("a source may do with its chunk what it likes once nobody reads any more", async () => {
  const chunk = new Uint8Array(BIG)
  const { stream, seen } = scripted([chunk], false)
  const { carried, streams, fds, end } = await play({ stdin: stream })
  let failure: unknown
  carried.catch((error: unknown) => (failure = error))
  await Bun.sleep(10)
  // In the same step, so the page finds both at once. The program goes on without its input.
  const closing = process.close(fds[0])
  send(chunk)
  await closing
  while (seen.cancels === 0) await Bun.sleep(1)
  await Bun.sleep(5)
  expect(failure).toBeUndefined()
  await end()
  await carried
  await streams.close()
  expect(seen.cancels).toBe(1)
})
test("a source that always has a chunk ready is never watched", async () => {
  const chunks = Array.from({ length: 64 }, () => new Uint8Array(PIPE_BYTES))
  const { stream } = scripted(chunks, true)
  const looks = looksForReaders()
  try {
    const { fds, carried, streams, end } = await play({ stdin: stream })
    while (await process.take(fds[0], PIPE_BYTES));
    expect(looks.count()).toBe(0)
    await end()
    await carried
    await streams.close()
  } finally {
    looks.stop()
  }
})
test("a slow source is watched only until its chunk is there", async () => {
  const CHUNKS = 30
  let left = CHUNKS
  const stdin = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await Bun.sleep(10)
      if (left-- === 0) return controller.close()
      controller.enqueue(encoder.encode("x"))
    },
  })
  const looks = looksForReaders()
  try {
    const { fds, carried, streams, end } = await play({ stdin })
    while (await process.take(fds[0], PIPE_BYTES));
    // If each chunk left one behind that goes on looking, these would be hundreds.
    expect(looks.count()).toBeGreaterThan(0)
    expect(looks.count()).toBeLessThan(5 * CHUNKS)
    await end()
    await carried
    await streams.close()
  } finally {
    looks.stop()
  }
})

// Output

test("the last bytes come before the end", async () => {
  const { streams, fds, carried, end } = await play({})
  await process.give(fds[1], encoder.encode("last"))
  await process.give(fds[2], encoder.encode("words"))
  await end()
  await carried
  const { stdout, stderr } = streams.results()
  expect([textOf(stdout.bytes), textOf(stderr.bytes)]).toEqual(["last", "words"])
})
test("a stopped command waits for nobody else who writes into its output, whenever the stop comes", async () => {
  const before = page.counts()
  for (let turns = 0; turns < TURNS; turns++) {
    const { promise: stopped, resolve: stop } = Promise.withResolvers<void>()
    const { streams, fds, carried, leave } = await play({}, stopped)
    await process.give(fds[1], encoder.encode("first"))
    const writeForEver = async (): Promise<void> => {
      while ((await process.give(fds[2], new Uint8Array(PIPE_BYTES))) >= 0);
    }
    const writing = writeForEver()
    for (let turn = 0; turn < turns; turn++) await undefined
    leave()
    stop()
    await carried
    await streams.close()
    await writing
    await streams.handedOver()
    expect(textOf(streams.results().stdout.bytes)).toBe("first")
  }
  expect(page.counts()).toEqual(before)
})
test("no callback is called after one has thrown", async () => {
  const calls: string[] = []
  const { fds, carried, streams } = await play({
    stdout: {
      onChunk: () => {
        calls.push("out")
        throw new Error("enough")
      },
    },
    stderr: { onChunk: () => void calls.push("err") },
  })
  await process.give(fds[1], encoder.encode("one"))
  await expect(carried).rejects.toThrow("enough")
  await process.give(fds[2], encoder.encode("two"))
  await process.give(fds[1], encoder.encode("three"))
  await Bun.sleep(5)
  expect(calls).toEqual(["out"])
  await streams.close()
})

test.each([
  [1, 2],
  [2, 1],
] as const)(
  "when both outputs have bytes, only the callback of %i is called",
  async (first, second) => {
    const calls: string[] = []
    const failing = (name: string) => ({
      onChunk: (): undefined => {
        calls.push(name)
        throw new Error(name)
      },
    })
    const streams = await openStreams(process, { stdout: failing("out"), stderr: failing("err") })
    await process.give(streams.given[first], encoder.encode("x"))
    await process.give(streams.given[second], encoder.encode("x"))
    await expect(streams.carry(NEVER)).rejects.toThrow()
    await Bun.sleep(5)
    expect(calls).toHaveLength(1)
    await streams.close()
  },
)
test("a page can send both outputs of a silent command away, and the next command has its own", async () => {
  const silent = await play({})
  await silent.end()
  await silent.carried
  const { stdout, stderr } = silent.streams.results()
  const buffers = [stdout.bytes.buffer, stderr.bytes.buffer] as ArrayBuffer[]
  structuredClone(buffers, { transfer: buffers })
  const next = await play({})
  await process.give(next.fds[1], encoder.encode("hello"))
  await next.end()
  await next.carried
  expect(textOf(next.streams.results().stdout.bytes)).toBe("hello")
})

// What a closed stream leaves behind

test("the streams of a command that failed take nothing from the next one", async () => {
  const fail = (): undefined => {
    throw new Error("enough")
  }
  const first = await play({ stdout: { onChunk: fail } })
  await process.give(first.fds[1], encoder.encode("x"))
  await expect(first.carried).rejects.toThrow("enough")
  // Its program goes on, and nothing has come from its `stderr` yet.
  await first.streams.close()
  const second = await play({})
  for (const fd of [second.fds[1], second.fds[2]]) await process.give(fd, encoder.encode("mine"))
  await Bun.sleep(5)
  await second.end()
  await second.carried
  const { stdout, stderr } = second.streams.results()
  expect([textOf(stdout.bytes), textOf(stderr.bytes)]).toEqual(["mine", "mine"])
  await first.end()
})
test("an input that is through is not closed again when its number belongs to the next command", async () => {
  const first = await play({ stdin: encoder.encode("in") })
  await process.take(first.fds[0], PIPE_BYTES)
  expect(await process.take(first.fds[0], PIPE_BYTES)).toBeUndefined()
  const second = await play({ stdin: encoder.encode("mine") })
  await first.end()
  await first.carried
  await first.streams.close()
  expect(textOf((await process.take(second.fds[0], PIPE_BYTES))!)).toBe("mine")
  for (const fd of [second.fds[1], second.fds[2]]) await process.give(fd, encoder.encode("out"))
  await second.end()
  await second.carried
  const { stdout, stderr } = second.streams.results()
  expect([textOf(stdout.bytes), textOf(stderr.bytes)]).toEqual(["out", "out"])
})
test("a program that goes on hears that nobody reads its output any more", async () => {
  const { fds, streams } = await play({})
  await Bun.sleep(1)
  await streams.close()
  // The page was waiting for this one, and drops it.
  await process.give(fds[1], encoder.encode("x"))
  while ((await process.give(fds[1], encoder.encode("x"))) >= 0) await Bun.sleep(1)
  expect(textOf(streams.results().stdout.bytes)).toBe("")
})
test("many commands leave no open file and no pipe behind", async () => {
  const before = page.counts()
  for (let command = 0; command < 100; command++) {
    const { fds, carried, streams, end } = await play({ stdin: encoder.encode("in") })
    await process.give(fds[1], encoder.encode("out"))
    await end()
    await carried
    await streams.close()
  }
  expect(page.counts()).toEqual(before)
})
