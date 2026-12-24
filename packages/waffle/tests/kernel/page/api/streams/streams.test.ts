/** The streams of a command on real pipes. The test is the program at their other ends. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { StreamOptions, Streams } from "../../../../../kernel/page/api/streams.ts"
import { openStreams } from "../../../../../kernel/page/api/streams.ts"
import type { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { nextTurn } from "../../../core.ts"
import { type OwnPage, openPage } from "./page-process.ts"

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
  end(): Promise<void>
}
async function play(options: StreamOptions): Promise<Playing> {
  const streams = await openStreams(process, options)
  const [stdin, stdout, stderr] = streams.given
  const { promise: over, resolve } = Promise.withResolvers<void>()
  const carried = streams.carry(over)
  carried.catch(() => {})
  const end = async (): Promise<void> => {
    await streams.handedOver()
    resolve()
  }
  return { streams, carried, fds: [stdin, stdout, stderr], end }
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
  const first = scripted([encoder.encode("hi")], true)
  const one = await play({ stdin: first.stream })
  await process.take(one.fds[0], PIPE_BYTES)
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
  expect([first.seen.cancels, next.seen.cancels]).toEqual([0, 1])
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
