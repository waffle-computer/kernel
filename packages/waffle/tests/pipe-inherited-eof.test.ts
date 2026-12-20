import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { WRITER_MASK_AT } from "../proc/pipe/ring.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, plainRealm } from "./fixtures/pipe-interleave.ts"

const controllers: PipeController[] = []
afterEach(() => {
  for (const pipe of controllers.splice(0)) pipe.dispose()
})

const byte = new Uint8Array([80])
const again = -PipeErrno.AGAIN

/** A second process inherits both ends before releasing its reservations without binding. */
function inheritedPipe() {
  const page = new PipeRealm()
  const pipe = new page.pipes.PipeController()
  controllers.push(pipe)
  const reader = plainRealm.adopt(pipe.retain(2, PipeDirection.READ))
  const writer = plainRealm.adopt(pipe.retain(2, PipeDirection.WRITE))
  const kernel = new SharedPipe(pipe.sharedHandle())
  const childReader = kernel.reserve(3, PipeDirection.READ)
  const childWriter = kernel.reserve(3, PipeDirection.WRITE)
  kernel.release(childWriter)
  kernel.release(childReader)
  return { pipe, reader, writer, kernel }
}

function expectDrained(reader: PipeEndpoint) {
  const readiness = reader.readiness()
  const count = reader.tryRead([new Uint8Array(1)])
  expect({ count, readiness }).toEqual({
    count: 0,
    readiness: { readable: true, writable: false, hangup: true, nbytes: 0 },
  })
}

/** Interleave after the mask load. A multi-slot read scans first for a
 * record, then checks contents on a miss. */
function duringCount(reader: PipeEndpoint, scans: number, run: () => void) {
  const guest = new PipeRealm()
  const endpoint = guest.adopt(reader)
  const { buffer } = endpoint.handle()
  const { load } = guest.atomics
  guest.atomics.load = ((array: Int32Array, at: number) => {
    const mask = array.buffer === buffer && array.byteOffset === WRITER_MASK_AT
    const value = load(array, at)
    if (mask && --scans === 0) {
      guest.atomics.load = load
      run()
    }
    return value
  }) as typeof load
  return endpoint
}

test("the last writer closes an empty inherited pipe", () => {
  const { reader, writer } = inheritedPipe()
  writer.close()
  expectDrained(reader)
})

test("the last writer closes a drained inherited pipe", () => {
  const { reader, writer } = inheritedPipe()
  const output = new Uint8Array(1)
  expect(writer.tryWrite([byte])).toBe(1)
  expect(reader.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  expect(reader.tryRead([output])).toBe(again)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  writer.close()
  expectDrained(reader)
})

test("an unbound writer reservation keeps a shared reader waiting", () => {
  const { kernel, reader, writer } = inheritedPipe()
  const reservation = kernel.reserve(4, PipeDirection.WRITE)
  writer.close()
  expect(reader.tryRead([new Uint8Array(1)])).toBe(again)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  kernel.release(reservation)
  expectDrained(reader)
})

test("reads and polls recheck the writer slot across last close and reuse", () => {
  const pipe = new PipeController({ maxWriters: 2 })
  controllers.push(pipe)
  const reader = pipe.retain(1, PipeDirection.READ)
  pipe.retain(2, PipeDirection.READ).close()
  const first = pipe.retain(2, PipeDirection.WRITE)
  const second = pipe.retain(3, PipeDirection.WRITE)
  const output = new Uint8Array(1)
  expect(reader.tryRead([output])).toBe(again)
  first.close()
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  second.close()
  expect(reader.tryRead([output])).toBe(0)

  const next = pipe.retain(5, PipeDirection.WRITE)
  expect(next.handle().slot).toBe(second.handle().slot)
  expect(next.handle().incarnation).toBeGreaterThan(second.handle().incarnation)
  expect(reader.readiness()).toMatchObject({ readable: false, hangup: false, nbytes: 0 })
  next.close()
  expect(reader.tryRead([output])).toBe(0)
  expectDrained(reader)
})

test("readiness rechecks bytes when a writer writes and closes during the first count", () => {
  const { reader, writer } = inheritedPipe()
  const endpoint = duringCount(reader, 1, () => {
    expect(writer.tryWrite([byte])).toBe(1)
    writer.close()
  })
  expect(endpoint.readiness().nbytes).toBe(1)
  expect(endpoint.readiness()).toMatchObject({ readable: true, hangup: true, nbytes: 1 })
})

test("a writer admitted during the count invalidates an empty read", () => {
  const { pipe, reader, writer } = inheritedPipe()
  writer.close()
  const endpoint = duringCount(reader, 2, () => {
    const next = pipe.retain(4, PipeDirection.WRITE)
    expect(next.tryWrite([byte])).toBe(1)
    next.close()
  })
  const output = new Uint8Array(1)
  expect(endpoint.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  expectDrained(endpoint)
})

/** The first mask load sees only the parent. Its successor claims an
 * earlier slot and the parent closes before the reader samples its cursor. */
function handoff(action: "read" | "poll", closeChild: boolean) {
  const pipe = new PipeController({ maxWriters: 2 })
  controllers.push(pipe)
  const reader = pipe.retain(1, PipeDirection.READ)
  const parent = pipe.retain(3, PipeDirection.WRITE)
  let child: PipeEndpoint | undefined
  const endpoint = duringCount(reader, 1, () => {
    child = parent.forProcess(4)
    parent.close()
    if (closeChild) child.close()
  })
  const output = new Uint8Array(1)
  if (action === "read") expect(endpoint.tryRead([output])).toBe(closeChild ? 0 : again)
  if (action === "poll")
    expect(endpoint.readiness()).toMatchObject({ readable: closeChild, hangup: closeChild })
  expect(child).toBeDefined()
  if (!closeChild) {
    expect(endpoint.tryRead([output])).toBe(again)
    expect(child!.tryWrite([byte])).toBe(1)
    child!.close()
    expect(endpoint.tryRead([output])).toBe(1)
    expect(output).toEqual(byte)
  }
  expectDrained(endpoint)
}

for (const action of ["read", "poll"] as const) {
  test(`a single-slot ${action} sees an inherited writer`, () => handoff(action, false))
  test(`a single-slot ${action} sees the inherited writer close`, () => handoff(action, true))

  test(`a second writer admitted during a single-slot ${action} publishes before the count`, () => {
    const pipe = new PipeController({ maxWriters: 2 })
    controllers.push(pipe)
    const reader = pipe.retain(1, PipeDirection.READ)
    const first = pipe.retain(2, PipeDirection.WRITE)
    const endpoint = duringCount(reader, 1, () => {
      const next = pipe.retain(3, PipeDirection.WRITE)
      expect(next.tryWrite([byte])).toBe(1)
      next.close()
    })
    if (action === "poll")
      expect(endpoint.readiness()).toMatchObject({ readable: true, hangup: false, nbytes: 1 })
    const output = new Uint8Array(1)
    expect(endpoint.tryRead([output])).toBe(1)
    expect(output).toEqual(byte)
    first.close()
    expectDrained(endpoint)
  })
}

test("an empty single-slot read checks reader lifetime after sampling", () => {
  const pipe = new PipeController()
  controllers.push(pipe)
  const reader = pipe.retain(1, PipeDirection.READ)
  const writer = pipe.retain(2, PipeDirection.WRITE)
  const endpoint = duringCount(reader, 1, () => reader.close())
  expect(endpoint.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.BADF)
  writer.close()
})

test("a single writer publishing after the ticket ceiling still makes progress", () => {
  const pipe = new PipeController()
  controllers.push(pipe)
  const reader = pipe.retain(1, PipeDirection.READ)
  const writer = pipe.retain(2, PipeDirection.WRITE)
  const endpoint = duringCount(reader, 1, () => {
    expect(writer.tryWrite([byte])).toBe(1)
  })
  const output = new Uint8Array(1)
  expect(endpoint.tryRead([output])).toBe(1)
  expect(output).toEqual(byte)
  writer.close()
  expectDrained(endpoint)
})
