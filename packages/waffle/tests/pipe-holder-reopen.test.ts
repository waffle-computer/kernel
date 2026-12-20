import { afterEach, expect, test } from "bun:test"
import { ENFILE } from "../core/control/errno.ts"
import { PipeDirection } from "../core/slot-kind.js"
import { KERNEL_FIFO_HOLDER_PID as HOLDER } from "../proc/identity.js"
import { INCARNATION_SHIFT, LAST_INCARNATION, RING_EPOCH_AT } from "../proc/pipe/ring.js"
import type { PipeController as ProductionPipeController, PipeReservation } from "../proc/pipes.js"
import { isolatedPipes } from "./fixtures/pipes-intrinsics.ts"

// A FIFO's pipe has one reserving process, its kernel holder, which keeps one home ring per
// direction. When the last opener in a direction closes, that ring freezes; the next opener
// reopens it in place. A held reader keeps reading across writers that come and go.
const { pipes, hooks } = isolatedPipes()
const { PipeController, PipePublicationRegistry, SharedPipe, pipeRingOffset } = pipes
type PipeController = ProductionPipeController
type Endpoint = ReturnType<PipeController["retain"]>

const GUEST = 7
const CHILD = 8
const PAUSE = hooks.pipePause
const controllers: PipeController[] = []
afterEach(() => {
  hooks.pipePause = PAUSE
  for (const controller of controllers.splice(0)) controller.dispose()
})

function fifoPipe(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController({ capacity: 64, ...options })
  controllers.push(pipe)
  return { pipe, shared: new SharedPipe(pipe.sharedHandle()) }
}
type Fifo = ReturnType<typeof fifoPipe>
function cell(): SharedArrayBuffer {
  return new SharedArrayBuffer(4)
}
async function reopen(fifo: Fifo, mode: PipeDirection): Promise<PipeReservation | undefined> {
  return fifo.shared.reopenHolderSlot(HOLDER, mode, new AbortController().signal)
}
async function open(fifo: Fifo, mode: PipeDirection): Promise<Endpoint> {
  const reservation = await reopen(fifo, mode)
  if (!reservation) throw new Error("the pipe closed")
  return fifo.pipe.bind(reservation, cell(), cell())
}
function write(writer: Endpoint, text: string): void {
  expect(writer.tryWrite([new TextEncoder().encode(text)])).toBe(text.length)
}
function receive(reader: Endpoint, size = 64): string {
  const buffer = new Uint8Array(size)
  const result = reader.tryRead([buffer])
  expect(result).toBeGreaterThan(0)
  return new TextDecoder().decode(buffer.subarray(0, result))
}
function settledRead(reader: Endpoint): number {
  return reader.tryRead([new Uint8Array(8)])
}
async function reopenedReader(fifo: Fifo): Promise<{ reader: Endpoint; writer: Endpoint }> {
  const writer = await open(fifo, PipeDirection.WRITE)
  ;(await open(fifo, PipeDirection.READ)).close()
  const reader = await open(fifo, PipeDirection.READ)
  return { reader, writer }
}

test("a held reader reads a writer that opens after the first one closed", async () => {
  const fifo = fifoPipe()
  const reader = await open(fifo, PipeDirection.READ)
  const first = await open(fifo, PipeDirection.WRITE)
  write(first, "a")
  first.close()
  expect(receive(reader)).toBe("a")
  expect(reader.tryRead([new Uint8Array(8)])).toBe(0)
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  expect(receive(reader)).toBe("b")
  second.close()
})

test("a reopened reader follows successive writers", async () => {
  const fifo = fifoPipe()
  const { reader, writer: held } = await reopenedReader(fifo)
  held.close()
  expect(settledRead(reader)).toBe(0)
  for (let round = 0; round < 32; round++) {
    const writer = await open(fifo, PipeDirection.WRITE)
    write(writer, `w${round}`)
    writer.close()
    expect(receive(reader)).toBe(`w${round}`)
    expect(settledRead(reader)).toBe(0)
  }
  expect(fifo.pipe.closed).toBe(false)
})

test("seeing EOF leaves a held reader open to the next writer", async () => {
  const fifo = fifoPipe()
  const { reader, writer } = await reopenedReader(fifo)
  const output = new Uint8Array(1)
  writer.close()
  expect(reader.tryRead([output])).toBe(0)
  expect(reader.readiness()).toMatchObject({ readable: true, hangup: true, nbytes: 0 })
  const next = await open(fifo, PipeDirection.WRITE)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  expect(reader.tryRead([output])).toBe(-pipes.PipeErrno.AGAIN)
  write(next, "b")
  next.close()

  expect(reader.tryRead([output])).toBe(1)
  expect(new TextDecoder().decode(output)).toBe("b")
  expect(reader.tryRead([output])).toBe(0)
})

test("a held reader gets both writers in order", async () => {
  const fifo = fifoPipe()
  const { reader, writer: first } = await reopenedReader(fifo)
  write(first, "a")
  first.close()
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  expect(receive(reader)).toBe("ab")
  second.close()
})

test("a second write during a read preserves both writers in order", async () => {
  const fifo = fifoPipe()
  const { reader, writer: first } = await reopenedReader(fifo)
  write(first, "a")
  first.close()
  const second = await open(fifo, PipeDirection.WRITE)
  let raced = false
  hooks.pipePause = (point) => {
    if (point !== "read.loaded" || raced) return
    raced = true
    write(second, "b")
  }
  const firstRead = receive(reader)
  expect(raced).toBe(true)
  expect(firstRead === "ab" ? firstRead : firstRead + receive(reader)).toBe("ab")
  second.close()
})

test("a writer can return before the reader closes and reopens", async () => {
  const fifo = fifoPipe()
  const { reader, writer: first } = await reopenedReader(fifo)
  first.close()
  expect(settledRead(reader)).toBe(0)
  const writer = await open(fifo, PipeDirection.WRITE)
  reader.close()
  // The closed reader's ring stays stopped, so the next reader can still reopen it.
  const next = await open(fifo, PipeDirection.READ)
  write(writer, "c")
  expect(receive(next)).toBe("c")
})

test("the next reader reads the rest of a write the last one left unread", async () => {
  const fifo = fifoPipe()
  const { reader, writer } = await reopenedReader(fifo)
  write(writer, "hello")
  expect(receive(reader, 2)).toBe("he")
  reader.close()
  const next = reopen(fifo, PipeDirection.READ)
  const reservation = await next
  expect(reservation).toBeDefined()
  expect(receive(fifo.pipe.bind(reservation!, cell(), cell()))).toBe("llo")
})

test("a home slot at its last incarnation refuses the next reopen with ENFILE", async () => {
  const fifo = fifoPipe()
  const reader = await open(fifo, PipeDirection.READ)
  const writer = await open(fifo, PipeDirection.WRITE)
  const slot = writer.handle().slot
  writer.close()
  const offset = pipeRingOffset({ ...writer.handle(), mode: PipeDirection.WRITE, slot })
  const epoch = new BigInt64Array(fifo.pipe.sharedHandle().buffer, offset + RING_EPOCH_AT, 1)
  Atomics.store(epoch, 0, BigInt(LAST_INCARNATION << INCARNATION_SHIFT))
  const error = await reopen(fifo, PipeDirection.WRITE).catch((caught: unknown) => caught)
  expect(error).toMatchObject({ errno: ENFILE })
  reader.close()
})

test("a failed cursor allocation leaves the home slot reopenable", async () => {
  const registry = new PipePublicationRegistry({ maxCells: 5 })
  registry.registerProcess(HOLDER)
  const fifo = fifoPipe({ registry, maxWriters: 1, maxReaders: 1 })
  const reader = await open(fifo, PipeDirection.READ)
  const first = await open(fifo, PipeDirection.WRITE)
  write(first, "a")
  first.close()
  // The reopen needs a fourth admission before it drops the old one; take it first.
  const filler = registry.allocate(HOLDER)
  const error = await reopen(fifo, PipeDirection.WRITE).catch((caught: unknown) => caught)
  expect(error).toMatchObject({ errno: ENFILE })
  registry.leave(filler)
  const second = await open(fifo, PipeDirection.WRITE)
  write(second, "b")
  expect(receive(reader)).toBe("ab")
})

/** Release the reader at the reopen's barrier, and let retirement try there when `retire`. */
async function reopenAgainstRetirement(retire: boolean) {
  const fifo = fifoPipe()
  const reader = await open(fifo, PipeDirection.READ)
  ;(await open(fifo, PipeDirection.WRITE)).close()
  let fired = false
  let retired = false
  hooks.pipePause = (point) => {
    if (point !== (retire ? "reclaim.advanced" : "reclaim.bound") || fired) return
    fired = true
    reader.close()
    if (retire) retired = fifo.shared.closed
  }
  const reservation = await reopen(fifo, PipeDirection.WRITE)
  expect(fired).toBe(true)
  return { fifo, reservation, retired }
}

test("retirement that wins against a reopen leaves the open a closed pipe", async () => {
  const { fifo, reservation, retired } = await reopenAgainstRetirement(true)
  expect(retired).toBe(true)
  expect(reservation).toBeUndefined()
  expect(fifo.shared.closed).toBe(true)
})

test("a reopen that wins against retirement keeps the pipe live", async () => {
  const { fifo, reservation } = await reopenAgainstRetirement(false)
  expect(reservation).toBeDefined()
  expect(fifo.shared.closed).toBe(false)
  fifo.pipe.bind(reservation!, cell(), cell()).close()
  expect(fifo.shared.closed).toBe(true)
})

test("a cancelled reopen gives up while the slot refuses it", async () => {
  const fifo = fifoPipe()
  const { reader, writer } = await reopenedReader(fifo)
  write(writer, "x")
  reader.close()
  const epoch = ringEpoch(fifo.pipe, reader)
  Atomics.add(epoch, 0, 1n)
  const controller = new AbortController()
  const pending = fifo.shared.reopenHolderSlot(HOLDER, PipeDirection.READ, controller.signal)
  controller.abort(new Error("cancelled"))
  await expect(pending).rejects.toThrow("cancelled")
  Atomics.sub(epoch, 0, 1n)
})

// The kernel also holds each pipe end a socket message carries, on a pipe that the process still
// reserves on. A message that is gone must leave the end sendable again.
function hold({ pipe, shared }: Fifo, pid: number, end: PipeDirection): Endpoint {
  return pipe.bind(shared.reserve(pid, end), cell(), cell())
}
function ringEpoch(pipe: PipeController, end: Endpoint): BigInt64Array {
  return new BigInt64Array(
    pipe.sharedHandle().buffer,
    pipeRingOffset(end.handle()) + RING_EPOCH_AT,
    1,
  )
}
for (const mode of [PipeDirection.WRITE, PipeDirection.READ]) {
  test(`a process reserves the ${mode} end again after its last release`, async () => {
    const fifo = fifoPipe()
    const { shared } = fifo
    const bind = (pid: number, end: PipeDirection) => hold(fifo, pid, end)
    const reader = bind(GUEST, PipeDirection.READ)
    const writer = bind(GUEST, PipeDirection.WRITE)
    const slots = new Set<number>()
    for (let round = 0; round < 2 * shared.ringCount(mode); round++) {
      const held = bind(HOLDER, mode)
      slots.add(held.handle().slot)
      const [from, to] = mode === PipeDirection.WRITE ? [held, reader] : [writer, held]
      write(from, "a")
      expect(receive(to)).toBe("a")
      held.close()
    }
    expect(slots.size).toBe(1)
    write(writer, "b")
    expect(receive(reader)).toBe("b")
    writer.close()
    expect(settledRead(reader)).toBe(0)
  })
}

for (const registered of [true, false]) {
  test(`a late reclaim leaves a slot its owner reopened alone, registry ${registered}`, () => {
    const registry = registered ? new PipePublicationRegistry({ maxCells: 64 }) : undefined
    for (const pid of [GUEST, CHILD, HOLDER]) registry?.registerProcess(pid)
    const fifo = fifoPipe({ maxReaders: 2, ...(registry && { registry }) })
    hold(fifo, GUEST, PipeDirection.READ)
    const writer = hold(fifo, GUEST, PipeDirection.WRITE)
    const first = hold(fifo, HOLDER, PipeDirection.READ)
    first.close()
    const late = isolatedPipes()
    const shared = new late.pipes.SharedPipe(fifo.pipe.sharedHandle())
    const compare = late.atomics.compareExchange
    let reopened: Endpoint | undefined
    // The other realm has found the slot closed and is about to reserve it for a new child.
    late.atomics.compareExchange = ((...args: Parameters<typeof compare>) => {
      const [, , expected, next] = args as unknown[]
      const reserves = expected === 0n && BigInt.asIntN(32, next as bigint) === BigInt(CHILD)
      if (!reopened && reserves) {
        reopened = hold(fifo, HOLDER, PipeDirection.READ)
        write(writer, "a")
      }
      const previous = compare(...args)
      return previous
    }) as typeof compare
    expect(() => shared.reserve(CHILD, PipeDirection.READ)).toThrow("process limit reached")
    expect(reopened!.handle().slot).toBe(first.handle().slot)
    expect(receive(reopened!)).toBe("a")
    writer.close()
    expect(settledRead(reopened!)).toBe(0)
  })
}

test("the only reader still gets its bytes when its own slot is busy", () => {
  const fifo = fifoPipe()
  const writer = hold(fifo, CHILD, PipeDirection.WRITE)
  const first = hold(fifo, GUEST, PipeDirection.READ)
  first.close()
  // A thread that has not left the closed ring yet keeps it from being reopened.
  const epoch = ringEpoch(fifo.pipe, first)
  Atomics.add(epoch, 0, 1n)
  const second = hold(fifo, GUEST, PipeDirection.READ)
  Atomics.sub(epoch, 0, 1n)
  expect(second.handle().slot).not.toBe(first.handle().slot)
  write(writer, "a")
  expect(receive(second)).toBe("a")
  writer.close()
  expect(settledRead(second)).toBe(0)
})

test("a revocation during the reopen wins", () => {
  const registry = new PipePublicationRegistry({ maxCells: 64 })
  for (const pid of [GUEST, HOLDER]) registry.registerProcess(pid)
  const fifo = fifoPipe({ registry })
  hold(fifo, GUEST, PipeDirection.READ)
  hold(fifo, HOLDER, PipeDirection.WRITE).close()
  let revoked = false
  hooks.pipePause = (point) => {
    if (point !== "reclaim.advanced" || revoked) return
    revoked = true
    registry.revoke(HOLDER)
  }
  const reserve = () => fifo.shared.reserve(HOLDER, PipeDirection.WRITE)
  expect(reserve).toThrow("pipe process is revoked")
  expect(revoked).toBe(true)
  expect(reserve).toThrow("pipe process is revoked")
})

test("a revocation between the check and the claim of a live slot wins", () => {
  const fifo = fifoPipe()
  hold(fifo, GUEST, PipeDirection.READ)
  hold(fifo, HOLDER, PipeDirection.WRITE)
  const late = isolatedPipes()
  const shared = new late.pipes.SharedPipe(fifo.pipe.sharedHandle())
  const compare = late.atomics.compareExchange
  let revoked = false
  late.atomics.compareExchange = ((...args: Parameters<typeof compare>) => {
    if (!revoked) {
      revoked = true
      fifo.pipe.revoke(HOLDER)
    }
    return compare(...args)
  }) as typeof compare
  expect(() => shared.reserve(HOLDER, PipeDirection.WRITE)).toThrow("pipe process is revoked")
  expect(revoked).toBe(true)
})

test("FIFO writers meet backpressure across successive opens", async () => {
  const capacity = 65_536
  const fifo = fifoPipe({ capacity })
  const { reader, writer: held } = await reopenedReader(fifo)
  const accepted: number[] = []
  const got: number[] = []
  const one = new Uint8Array(1)
  let refused = false
  let writer = held
  for (let round = 0; round < 8; round++) {
    const data = Uint8Array.from({ length: capacity }, (_, at) => (round * 31 + at) & 0xff)
    const written = writer.tryWrite([data])
    if (written < capacity) refused = true
    accepted.push(...data.subarray(0, Math.max(0, written)))
    writer.close()
    expect(reader.tryRead([one])).toBe(1)
    got.push(one[0]!)
    expect(accepted.length - got.length).toBeLessThanOrEqual(capacity)
    writer = await open(fifo, PipeDirection.WRITE)
  }
  writer.close()
  expect(refused).toBe(true)
  const buffer = new Uint8Array(capacity)
  for (let turn = 0; turn < 64; turn++) {
    const count = reader.tryRead([buffer])
    if (count === 0) break
    if (count > 0) got.push(...buffer.subarray(0, count))
  }
  expect(got.length).toBe(accepted.length)
  expect(got).toEqual(accepted)
})
