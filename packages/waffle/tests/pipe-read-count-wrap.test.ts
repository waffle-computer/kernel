import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { ReadableEdges } from "../proc/pipe/epoll.js"
import { PipeController } from "../proc/pipes.js"
import { watchPipeEdges } from "./fixtures/pipe-epoll.ts"

// A pipe counts its bytes in 32 bits. A program that moves about 4 GiB between two waits brings that
// count back to what its EPOLLET watch saw last, and still needs the event for what is in the pipe.
const { READ, WRITE } = PipeDirection
const CAPACITY = 65_536
const COUNTED_BYTES = 2 ** 32

const pipes: PipeController[] = []
afterEach(() => {
  for (const pipe of pipes.splice(0)) pipe.dispose()
})

/** Two processes write to a pipe whose watch took the event of `seen` bytes from the first. */
async function watched(seen: number) {
  const pipe = new PipeController()
  pipes.push(pipe)
  const reader = pipe.retain(10, READ)
  const writer = pipe.retain(20, WRITE)
  const other = pipe.retain(21, WRITE)
  const watch = await watchPipeEdges(pipe, reader)
  const buffer = new Uint8Array(CAPACITY)
  const write = (size: number, end = writer) =>
    expect(end.tryWrite([buffer.subarray(0, size)])).toBe(size)
  write(seen)
  expect(watch.wait()).toBe(PollEvent.POLLIN)
  return {
    watch,
    write,
    writeOther: (size: number) => write(size, other),
    /** One kernel reply to a read that asks for `asked` bytes. */
    read: (asked: number) => expect(reader.tryRead([buffer], asked)).toBe(CAPACITY),
    /** Fill and empty the pipe until `moved` more bytes went through it. */
    stream(moved: number) {
      for (let left = moved; left > 0; left -= CAPACITY)
        if (writer.tryWrite([buffer]) !== CAPACITY || reader.tryRead([buffer]) !== CAPACITY)
          throw new Error("the pipe took or gave less than its capacity")
    },
  }
}

test("a short read gives an event although its step makes up for the bytes the count lacks", async () => {
  const seen = 4098
  const left = 4096
  const { watch, write, writeOther, read, stream } = await watched(seen)
  write(CAPACITY - seen)
  read(CAPACITY)
  stream(COUNTED_BYTES - 2 * CAPACITY)
  write(CAPACITY)
  writeOther(left)
  read(2 * CAPACITY)
  expect(watch.wait()).toBe(PollEvent.POLLIN)
  expect(watch.wait()).toBe(0)
  watch.close()
})

test("exactly 4 GiB later, bytes in the pipe are an event", async () => {
  const { watch, write, read, stream } = await watched(CAPACITY)
  read(CAPACITY)
  stream(COUNTED_BYTES - CAPACITY)
  write(CAPACITY)
  expect(watch.wait()).toBe(PollEvent.POLLIN)
  expect(watch.wait()).toBe(0)
  watch.close()
})

test("the write tickets show a wrapped byte count, also when their own low half wrapped", () => {
  const edges = new ReadableEdges(CAPACITY)
  const first = edges.scan(1, 0, 1n)
  expect(edges.scan(1, 0, 2n)).toBe(first)
  // 4 GiB of one-byte writes.
  const wrapped = edges.scan(1, 0, 1n + BigInt(COUNTED_BYTES))
  expect(wrapped).not.toBe(first)
  expect(edges.scan(1, 0, 1n + BigInt(COUNTED_BYTES))).toBe(wrapped)
})

test("admitting an idle writer at 2 GiB does not repeat EPOLLIN", async () => {
  const pipe = new PipeController()
  pipes.push(pipe)
  const reader = pipe.retain(10, READ)
  const writer = pipe.retain(20, WRITE)
  const watch = await watchPipeEdges(pipe, reader)
  const buffer = new Uint8Array(CAPACITY)
  const HALF_COUNTED = COUNTED_BYTES / 2
  for (let moved = 0; moved < HALF_COUNTED - CAPACITY; moved += CAPACITY) {
    if (writer.tryWrite([buffer]) !== CAPACITY || reader.tryRead([buffer]) !== CAPACITY)
      throw new Error("2 GiB stream failed")
  }
  expect(writer.tryWrite([buffer])).toBe(CAPACITY)
  expect(watch.wait()).toBe(PollEvent.POLLIN)
  expect(watch.wait()).toBe(0)
  // Retaining a second writer switches counting from openBytes() to queued() with identical bytes.
  const idle = pipe.retain(21, WRITE)
  expect(watch.wait()).toBe(0)
  // Draining and writing again still delivers a real EPOLLIN event.
  expect(reader.tryRead([buffer])).toBe(CAPACITY)
  expect(idle.tryWrite([buffer.subarray(0, 1)])).toBe(1)
  expect(watch.wait()).toBe(PollEvent.POLLIN)
  expect(watch.wait()).toBe(0)
  watch.close()
}, 30000)
