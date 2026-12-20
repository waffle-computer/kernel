import { afterEach, describe, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID as HOLDER } from "../proc/identity.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, auditPipePages, plainRealm } from "./fixtures/pipe-interleave.ts"
import { ReturnStep, awaitStep, reachStep } from "./fixtures/pipe-return-steps.ts"

const { READ, WRITE } = PipeDirection
const AGAIN = -PipeErrno.AGAIN
const PIPE_BUF = 4096
const CAPACITY = 65_536
/** Not a power of two, so a lost, repeated or swapped page shows. */
const PERIOD = 251
/** A pipeful from any place in the period. */
const PATTERN = Uint8Array.from({ length: PERIOD + CAPACITY }, (_, at) => at % PERIOD)

const teardown: (() => void)[] = []
afterEach(() => {
  for (const undo of teardown.splice(0)) undo()
})

/** A pipe's bytes, numbered in the order it accepted them. */
class Bytes {
  sent = 0
  received = 0
  get left(): number {
    return this.sent - this.received
  }
  next(size: number): Uint8Array {
    const from = this.sent % PERIOD
    return PATTERN.slice(from, from + size)
  }
  write(writer: PipeEndpoint, size: number): number {
    const count = writer.tryWrite([this.next(size)])
    this.sent += Math.max(0, count)
    return count
  }
  read(reader: PipeEndpoint, size: number): number {
    const buffer = new Uint8Array(size)
    const count = reader.tryRead([buffer])
    if (count <= 0) return count
    const from = this.received % PERIOD
    expect(buffer.subarray(0, count)).toEqual(PATTERN.subarray(from, from + count))
    this.received += count
    return count
  }
  drain(reader: PipeEndpoint, size: number): void {
    while (this.left) expect(this.read(reader, size)).toBeGreaterThan(0)
    expect(this.read(reader, size)).toBe(0)
  }
}

async function fifoWithReturningWriter(capacity: number) {
  const realm = new PipeRealm()
  const pipe = new realm.pipes.PipeController({ capacity })
  teardown.push(() => pipe.dispose())
  const shared = new SharedPipe(pipe.sharedHandle())
  const cell = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const open = async (mode: PipeDirection) => {
    const reservation = await shared.reopenHolderSlot(HOLDER, mode, new AbortController().signal)
    return plainRealm.adopt(pipe.bind(reservation!, cell(), cell()))
  }
  const writer = await open(WRITE)
  ;(await open(READ)).close()
  const reader = await open(READ)

  const worker = new Worker(new URL("./fixtures/pipe-return-worker.ts", import.meta.url).href)
  teardown.push(() => worker.terminate())
  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  const message = () =>
    new Promise<unknown>((resolve, reject) => {
      worker.onmessage = ({ data }) => resolve(data)
      worker.onerror = ({ message: reason }) => reject(new Error(reason))
    })
  const start = async (bytes: Uint8Array): Promise<void> => {
    const ready = message()
    worker.postMessage({ handle: pipe.sharedHandle(), gate, bytes })
    await ready
  }
  return { realm, pipe, writer, reader, gate, start, message }
}

describe("a FIFO writer returns during a read on another thread", () => {
  for (const capacity of [16_384, CAPACITY])
    for (const size of [100, PIPE_BUF, 10_000])
      test(`${capacity} bytes: the returning writer appends ${size} bytes`, async () => {
        const fifo = await fifoWithReturningWriter(capacity)
        const { realm, writer, reader, gate } = fifo
        const reading = realm.adopt(reader)
        const bytes = new Bytes()
        expect(bytes.write(writer, 20)).toBe(20)
        await fifo.start(bytes.next(size))
        writer.close()
        const written = fifo.message()
        realm.pause("read.copied", () => {
          reachStep(gate, ReturnStep.OPEN)
          awaitStep(gate, ReturnStep.ADVANCED)
          reachStep(gate, ReturnStep.WRITE)
          awaitStep(gate, ReturnStep.CLOSED)
        })
        expect(bytes.read(reading, 10)).toBe(10)
        expect(realm.settled).toBe(true)
        expect(await written).toBe(size)
        bytes.sent += size
        bytes.drain(reader, capacity)
        expect(auditPipePages(reader.handle())).toEqual([])
      })
})

/** `writable` says what a write of PIPE_BUF bytes does next. */
function writeAsPolled(bytes: Bytes, writer: PipeEndpoint): boolean {
  const { writable } = writer.readiness()
  expect(bytes.write(writer, PIPE_BUF)).toBe(writable ? PIPE_BUF : AGAIN)
  return writable
}

test("a returning FIFO writer is writable exactly while a write fits, through every reopen", async () => {
  const pipe = new PipeController({ capacity: CAPACITY })
  teardown.push(() => pipe.dispose())
  const shared = new SharedPipe(pipe.sharedHandle())
  const cell = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const open = async (mode: PipeDirection) =>
    pipe.bind(
      (await shared.reopenHolderSlot(HOLDER, mode, new AbortController().signal))!,
      cell(),
      cell(),
    )
  const bytes = new Bytes()
  let writer = await open(WRITE)
  ;(await open(READ)).close()
  const reader = await open(READ)
  const seen = { writable: 0, full: 0 }
  for (let round = 0; round < 12; round++) {
    // One odd byte moves the ring off its page boundaries.
    bytes.write(writer, 1)
    while (writeAsPolled(bytes, writer)) seen.writable++
    seen.full++
    const woken = writer.waitWritable()
    while (!writer.readiness().writable) expect(bytes.read(reader, 3 * PIPE_BUF)).toBeGreaterThan(0)
    await woken
    expect(writeAsPolled(bytes, writer)).toBe(true)
    writer.close()
    bytes.read(reader, CAPACITY)
    writer = await open(WRITE)
  }
  writer.close()
  bytes.drain(reader, CAPACITY)
  expect(bytes.left).toBe(0)
  expect(seen.writable).toBeGreaterThan(12)
  expect(seen.full).toBe(12)
})
