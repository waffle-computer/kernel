import { expect, test } from "bun:test"
import { CommandInput } from "../browser/command-input.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"

test("command stdin yields to a task while the source produces only empty chunks", async () => {
  const pipe = new PipeController({ relay: "manual" })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  let pulls = 0
  let cancelled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = Promise.withResolvers<void>()
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      timer ??= setTimeout(stop.resolve, 0)
      controller.enqueue(new Uint8Array(0))
    },
    cancel() {
      cancelled = true
      return new Promise(() => {})
    },
  })
  const errors: unknown[] = []
  const input = new CommandInput(writer, source, (error) => errors.push(error))
  try {
    await stop.promise
    expect(pulls).toBeGreaterThan(1)
    await input.stop()
    expect(cancelled).toBe(true)
    expect(source.locked).toBe(true)
    expect(writer.live).toBe(false)
    expect(errors).toEqual([])
  } finally {
    await input.stop()
    clearTimeout(timer)
    reader.close()
    pipe.dispose()
  }
})

function scriptedSource(chunks: readonly unknown[], close: boolean) {
  const pending = Array.from(chunks)
  let cancellations = 0
  const stream = new ReadableStream({
    pull(controller) {
      if (pending.length) controller.enqueue(pending.shift())
      else if (close) controller.close()
    },
    cancel() {
      cancellations++
    },
  })
  return { stream, cancellations: () => cancellations }
}

/** Feeds `source` to a command's stdin until it closes; answers what arrived and what failed. */
async function fedInput(source: ReadableStream<Uint8Array>) {
  const pipe = new PipeController({ relay: "manual" })
  const reader = pipe.retain(1, "read")
  const writer = pipe.retain(2, "write")
  const errors: unknown[] = []
  const input = new CommandInput(writer, source, (error) => errors.push(error))
  const bytes = new Uint8Array(16)
  try {
    const deadline = performance.now() + HANG_CAP
    while (writer.live && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 0))
    expect(writer.live).toBe(false)
    const count = reader.tryRead([bytes])
    return { errors, text: new TextDecoder().decode(bytes.subarray(0, Math.max(count, 0))) }
  } finally {
    await input.stop()
    reader.close()
    pipe.dispose()
  }
}

test("command stdin reads a stream to its end, keeps it locked and never cancels it", async () => {
  const source = scriptedSource([Uint8Array.of(104, 105)], true)
  expect(await fedInput(source.stream)).toEqual({ errors: [], text: "hi" })
  expect(source.cancellations()).toBe(0)
  expect(source.stream.locked).toBe(true)
})

test("command stdin cancels a stream that gives it something other than bytes", async () => {
  const source = scriptedSource(["text"], false)
  const { errors } = await fedInput(source.stream)
  expect(errors).toEqual([new TypeError("Command stdin requires byte chunks")])
  expect(source.cancellations()).toBe(1)
})

/** Longer than any of these takes, and shorter than the runner's own limit. */
const HANG_CAP = 10_000
const CAPACITY = 65_536

test.each([CAPACITY, CAPACITY + 1, 69_622, 69_632, 69_633, 135_168, 200_000])(
  "command stdin of %i bytes goes in while the reader pauses between sips",
  async (size) => {
    const pipe = new PipeController({ relay: "manual" })
    const reader = pipe.retain(1, "read")
    const errors: unknown[] = []
    const bytes = Uint8Array.from({ length: size }, (_, index) => index % 251)
    const input = new CommandInput(pipe.retain(2, "write"), bytes, (error) => errors.push(error))
    const received: Uint8Array[] = []
    try {
      let total = 0
      const deadline = performance.now() + HANG_CAP
      // Ten bytes first, so the last piece meets a pipe with a few bytes free.
      for (let want = 10; total < size; want = 4096) {
        expect(performance.now()).toBeLessThan(deadline)
        await new Promise((resolve) => setTimeout(resolve, 0))
        const sip = new Uint8Array(want)
        const count = reader.tryRead([sip])
        if (count <= 0) continue
        received.push(sip.subarray(0, count))
        total += count
      }
      expect(Buffer.concat(received).equals(bytes)).toBe(true)
      expect(errors).toEqual([])
    } finally {
      await input.stop()
      reader.close()
      pipe.dispose()
    }
  },
)

test("command stdin lets timers run while a writable pipe keeps refusing it", async () => {
  let refused = 0
  let closed = false
  const writer = {
    tryWrite() {
      // Past this many promise jobs no timer has run: give up instead of hanging the runner.
      if (++refused > 1_000_000) throw new Error("no task ran between refused writes")
      return -PipeErrno.AGAIN
    },
    waitWritable: () => Promise.resolve(),
    waitReaderHangup: () => new Promise<void>(() => {}),
    close: () => void (closed = true),
  } satisfies Pick<PipeEndpoint, "tryWrite" | "waitWritable" | "waitReaderHangup" | "close">
  const errors: unknown[] = []
  const input = new CommandInput(writer as unknown as PipeEndpoint, Uint8Array.of(1), (error) =>
    errors.push(error),
  )
  await new Promise((resolve) => setTimeout(resolve, 5))
  void input.stop()
  expect(closed).toBe(true)
  expect(errors).toEqual([])
  expect(refused).toBeGreaterThan(1)
})
