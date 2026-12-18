import { afterEach, describe, expect, test } from "bun:test"
import { initializeBootstrapClaim, pipeReservationOwner } from "../core/control/bootstrap-claim.js"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID as HOLDER } from "../proc/identity.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, auditPipePages, eachStep, plainRealm } from "./fixtures/pipe-interleave.ts"
import { ReturnStep, awaitStep, reachStep } from "./fixtures/pipe-return-steps.ts"

// After the last close the relay frees the pages that the writers left, so that one delivery can
// hold a whole pipeful. Here a writer returns, or its slot changes hands, inside that turn.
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
    for (let at = 0; at < count; at++)
      if (buffer[at] !== (this.received + at) % PERIOD)
        throw new Error(`byte ${this.received + at} is ${buffer[at]}`)
    this.received += Math.max(0, count)
    return count
  }
  /** Read to the end, with a turn of the relay after each EAGAIN. Returns the size of each read. */
  drain(pipe: Pick<PipeController, "pumpRelay">, reader: PipeEndpoint, size: number): number[] {
    const sizes: number[] = []
    let refused = 0
    for (;;) {
      const count = this.read(reader, size)
      if (count === 0) return sizes
      if (count > 0) sizes.push(count)
      refused = count === AGAIN ? refused + 1 : 0
      if (refused > 8) throw new Error(`stuck with ${this.left} bytes left`)
      if (refused) pipe.pumpRelay()
    }
  }
}

/** A FIFO that a relay serves, whose turns run in `realm`, and a writer on another thread. */
async function fifoWithReturningWriter(capacity: number) {
  const realm = new PipeRealm()
  const pipe = new realm.pipes.PipeController({ relay: "manual", capacity, reopenable: true })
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

describe("a FIFO writer that returns on another thread during the relay's turn", () => {
  for (const capacity of [16_384, CAPACITY])
    for (const size of [100, PIPE_BUF, 10_000])
      test(`${capacity} bytes: while the relay sweeps its slot, and keeps the ${size} it writes`, async () => {
        const fifo = await fifoWithReturningWriter(capacity)
        const { realm, pipe, writer, reader, gate } = fifo
        const bytes = new Bytes()
        // Two writes: one alone is delivered without being staged.
        for (let n = 0; n < 2; n++) expect(bytes.write(writer, 10)).toBe(10)
        await fifo.start(bytes.next(size))
        writer.close()
        expect(bytes.read(reader, capacity)).toBe(AGAIN)
        let inSweep = false
        realm.pause("relay.staged", () => {
          reachStep(gate, ReturnStep.OPEN)
          awaitStep(gate, ReturnStep.ADVANCED)
        })
        // Only a relay that sweeps the reopening slot gets here.
        realm.pause("sweep.cursors", () => {
          inSweep = true
          reachStep(gate, ReturnStep.WRITE)
          awaitStep(gate, ReturnStep.CLOSED)
        })
        const written = fifo.message()
        pipe.pumpRelay()
        realm.clear()
        if (!inSweep) reachStep(gate, ReturnStep.WRITE)
        expect(await written).toBe(size)
        bytes.sent += size
        bytes.drain(pipe, reader, capacity)
        expect(bytes.left).toBe(0)
        pipe.pumpRelay()
        expect(auditPipePages(reader.handle())).toEqual([])
      })

  for (const capacity of [16_384, CAPACITY])
    test(`${capacity} bytes: between staging and delivery, and fills the pipe`, async () => {
      const fifo = await fifoWithReturningWriter(capacity)
      const { realm, pipe, writer, reader, gate } = fifo
      const bytes = new Bytes()
      for (let n = 0; n < 2; n++) expect(bytes.write(writer, capacity / 2)).toBe(capacity / 2)
      await fifo.start(bytes.next(capacity))
      writer.close()
      expect(bytes.read(reader, capacity)).toBe(AGAIN)
      realm.pause("relay.deliver", () => {
        reachStep(gate, ReturnStep.WRITE)
        awaitStep(gate, ReturnStep.CLOSED)
      })
      const written = fifo.message()
      pipe.pumpRelay()
      expect(realm.settled).toBe(true)
      // It takes pages that the delivery counted on.
      expect(await written).toBeGreaterThan(0)
      bytes.sent += Number(await written)
      const held = bytes.left
      const sizes = bytes.drain(pipe, reader, capacity)
      expect(sizes[0]).toBe(capacity)
      expect(sizes.length).toBe(Math.ceil(held / capacity))
      expect(bytes.left).toBe(0)
    })
})

/** The pipe code that the relay runs in. */
type RelayPipes = { readonly pipes: Pick<PipeRealm["pipes"], "PipeController"> }

const WRITERS = 6
/** The pid that fills the pipe. The others, 1 to 5, are idle, and each pid has its own slot. */
const BUSY = WRITERS

/** A relay pipe with five drained writers that each keep one shared page: they wrote last on the
 * third page of their ring, after the two that a writer has for itself. */
function idleWriters({ pipes }: RelayPipes = plainRealm) {
  const pipe = new pipes.PipeController({ relay: "manual", maxWriters: WRITERS })
  teardown.push(() => pipe.dispose())
  const first = pipe.retain(100, READ)
  const reader = pipe.retain(101, READ)
  const busy = pipe.retain(BUSY, WRITE)
  const idle = Array.from({ length: WRITERS - 1 }, (_, n) => pipe.retain(n + 1, WRITE))
  const bytes = new Bytes()
  for (const writer of idle)
    for (const size of [1, PIPE_BUF, PIPE_BUF]) expect(bytes.write(writer, size)).toBe(size)
  while (bytes.left) if (bytes.read(first, CAPACITY) === AGAIN) pipe.pumpRelay()
  expect(bytes.read(first, CAPACITY)).toBe(AGAIN)
  return { pipe, reader, busy, idle, bytes }
}

/** The busy writer fills the pipe, and the relay stages all of it while that writer is open. */
function stageAll({ pipe, reader, busy, bytes }: ReturnType<typeof idleWriters>): void {
  bytes.write(busy, CAPACITY)
  pipe.pumpRelay()
  bytes.write(busy, CAPACITY - bytes.left)
  expect(bytes.read(reader, CAPACITY)).toBe(AGAIN)
  pipe.pumpRelay()
  pipe.pumpRelay()
}

/** A process starts to reopen each idle writer's slot and dies there. `then` runs after that. */
function dieReopening(pipe: PipeController, pids: readonly number[], then: () => void): void {
  const [pid, ...others] = pids
  if (pid === undefined) return then()
  const realm = new PipeRealm()
  const claim = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  initializeBootstrapClaim(claim)
  const shared = new realm.pipes.SharedPipe(pipe.sharedHandle(), { bootstrapClaim: claim.buffer })
  let died = false
  let failure: unknown
  realm.pause("reclaim.advanced", () => {
    died = true
    try {
      pipe.recoverReservations(pipeReservationOwner(claim))
      dieReopening(pipe, others, then)
    } catch (error) {
      failure = error
    }
  })
  // What the dead process would do after the pause does not count: `then` checked all there is.
  try {
    shared.reserve(pid + WRITERS, WRITE)
  } catch {}
  if (failure) throw failure
  expect(died).toBe(true)
}

/** A writer that opens now and fills the pipe until a write is refused, or nothing if every slot is
 * busy or the pipe still has room. */
function fullAfterOpening(shared: SharedPipe): PipeEndpoint | undefined {
  const cell = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  let writer: PipeEndpoint
  try {
    writer = shared.bind(shared.reserve(BUSY + WRITERS, WRITE), cell(), cell())
  } catch {
    return undefined
  }
  while (writer.tryWrite([PATTERN.subarray(0, PIPE_BUF)]) > 0);
  return writer.readiness().writable ? undefined : writer
}

describe("pages that drained writers keep", () => {
  test("are free for the delivery after the last close, though nothing was left to stage", () => {
    const opened = idleWriters()
    const { pipe, reader, busy, idle, bytes } = opened
    stageAll(opened)
    for (const writer of idle.concat(busy)) writer.close()
    const held = bytes.left
    const sizes = bytes.drain(pipe, reader, CAPACITY)
    expect(sizes[0]).toBe(Math.min(CAPACITY, held))
    expect(bytes.left).toBe(0)
  })

  test("are free although the process that reopened the slot died on the way", () => {
    const opened = idleWriters()
    const { pipe, reader, busy, idle, bytes } = opened
    for (const writer of idle) writer.close()
    let checked = false
    const pids = idle.map((writer) => writer.pid)
    dieReopening(pipe, pids, () => {
      stageAll(opened)
      busy.close()
      const held = bytes.left
      const sizes = bytes.drain(pipe, reader, CAPACITY)
      expect(sizes[0]).toBe(Math.min(CAPACITY, held))
      expect(bytes.left).toBe(0)
      pipe.pumpRelay()
      expect(auditPipePages(reader.handle())).toEqual([])
      checked = true
    })
    expect(checked).toBe(true)
  })

  // With nothing to deliver, the sweep is the only thing that can tell the writer.
  test("wake a writer that found the pipe full at any step of the turn that frees them", () => {
    let freed = 0
    const realm = new PipeRealm()
    for (let step = 1, reached = true; reached; step++) {
      reached = false
      const { pipe, busy, idle } = idleWriters(realm)
      for (const writer of idle.concat(busy)) writer.close()
      const shared = new SharedPipe(pipe.sharedHandle())
      let late: PipeEndpoint | undefined
      let seen = 0
      eachStep(
        realm,
        (n) => {
          if (n !== step) return
          reached = true
          late = fullAfterOpening(shared)
          if (late) seen = Atomics.load(late.notification, 0)
        },
        () => pipe.pumpRelay(),
      )
      if (late?.readiness().writable) {
        freed++
        expect(Atomics.load(late.notification, 0)).not.toBe(seen)
      }
      pipe.dispose()
    }
    expect(freed).toBeGreaterThan(0)
  })

  test("and delivered bytes wake a writer that waits for room", async () => {
    const opened = idleWriters()
    const { pipe, reader, busy, idle, bytes } = opened
    stageAll(opened)
    for (const writer of idle.concat(busy)) writer.close()
    // It opens after the last close, and the pipe has no room for it.
    const late = pipe.retain(BUSY + WRITERS, WRITE)
    while (bytes.write(late, PIPE_BUF) > 0);
    expect(late.readiness().writable).toBe(false)
    const woken = late.waitWritable()
    while (!late.readiness().writable) if (bytes.read(reader, PIPE_BUF) === AGAIN) pipe.pumpRelay()
    await woken
    expect(bytes.write(late, PIPE_BUF)).toBe(PIPE_BUF)
    late.close()
    bytes.drain(pipe, reader, CAPACITY)
    expect(bytes.left).toBe(0)
  })
})

/** `writable` says what a write of PIPE_BUF bytes does next. */
function writeAsPolled(bytes: Bytes, writer: PipeEndpoint): boolean {
  const { writable } = writer.readiness()
  expect(bytes.write(writer, PIPE_BUF)).toBe(writable ? PIPE_BUF : AGAIN)
  return writable
}

test("a returning FIFO writer is writable exactly while a write fits, through every delivery", async () => {
  const pipe = new PipeController({ relay: "manual", capacity: CAPACITY, reopenable: true })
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
    while (!writer.readiness().writable)
      if (bytes.read(reader, 3 * PIPE_BUF) === AGAIN) pipe.pumpRelay()
    await woken
    expect(writeAsPolled(bytes, writer)).toBe(true)
    writer.close()
    bytes.read(reader, CAPACITY)
    pipe.pumpRelay()
    writer = await open(WRITE)
  }
  writer.close()
  bytes.drain(pipe, reader, CAPACITY)
  expect(bytes.left).toBe(0)
  expect(seen.writable).toBeGreaterThan(12)
  expect(seen.full).toBe(12)
})
