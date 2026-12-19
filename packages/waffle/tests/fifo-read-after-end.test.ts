import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { Errno } from "../vfs/errno.js"
import {
  EndpointIoOp,
  EndpointReadiness,
  ENDPOINT_POLL_NBYTES_SHIFT,
} from "../vfs/transport/lane-layout.js"
import { PipeRingRelay, pipeReservation } from "../vfs/worker/pipe-ring-relay.js"

// A FIFO's reader stays open past the end of the file. Linux returns 0 only with no writer and no
// byte left, so a writer that opens, writes and closes is read next, however late the relay is.
const { READ, WRITE } = PipeDirection
const AGAIN = -PipeErrno.AGAIN
const USER = 7n

const pipes: PipeController[] = []
afterEach(() => {
  for (const pipe of pipes.splice(0)) pipe.dispose()
})

/** A FIFO that the relay serves: its reader opened again while a writer held it. */
async function fifoAtItsEnd() {
  const pipe = new PipeController({ relay: "manual", capacity: 64, reopenable: true })
  pipes.push(pipe)
  const kernel = new PipeRingRelay({
    map: async () => pipe.sharedHandle(),
    release: async () => undefined,
    unmap() {},
  })
  const fifo = kernel.adoptFifo(pipe.sharedHandle(), USER)
  const shared = new SharedPipe(pipe.sharedHandle())
  const reserve = async (direction: PipeDirection) =>
    (await fifo.reserve(direction, new AbortController().signal))!
  const cell = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const openWriter = async (): Promise<PipeEndpoint> => {
    const { ring } = await reserve(WRITE)
    return shared.bind(pipeReservation({ ring, direction: WRITE }), cell(), cell())
  }
  const first = await openWriter()
  fifo.release(await reserve(READ))
  const { ring } = await reserve(READ)
  const target = { ring, direction: READ, user: USER, adopted: true } as const
  const read = async (): Promise<number | string> => {
    const reply = new Uint8Array(8)
    const { res } = await kernel.serve(target, EndpointIoOp.READ, new Uint8Array(0), 8, reply)
    return res > 0n ? new TextDecoder().decode(reply.subarray(0, Number(res))) : Number(res)
  }
  const poll = async () => {
    const reply = await kernel.serve(
      target,
      EndpointIoOp.POLL,
      new Uint8Array(0),
      0,
      new Uint8Array(0),
    )
    const bits = Number(reply.res & ((1n << ENDPOINT_POLL_NBYTES_SHIFT) - 1n))
    return { bits, nbytes: Number(reply.res >> ENDPOINT_POLL_NBYTES_SHIFT) }
  }
  const end = shared.view(pipeReservation(target))
  first.close()
  pipe.pumpRelay()
  expect(pipe.mode).toBe("relay")
  expect(await read()).toBe(0)
  return { pipe, kernel, target, end, openWriter, read, poll }
}

test("a writer that returned and closed again is read before the end shows", async () => {
  const { pipe, openWriter, read } = await fifoAtItsEnd()
  for (const text of ["a", "bc", "d"]) {
    const writer = await openWriter()
    writer.tryWrite([new TextEncoder().encode(text)])
    writer.close()
    // The relay has not run since, so the delivery still stands at the earlier end.
    expect(await read()).toBe(AGAIN)
    pipe.pumpRelay()
    expect(await read()).toBe(text)
    pipe.pumpRelay()
    expect(await read()).toBe(0)
  }
})

test("an open writer is no end, and its close is one again", async () => {
  const { pipe, openWriter, read } = await fifoAtItsEnd()
  const writer = await openWriter()
  expect(await read()).toBe(AGAIN)
  writer.close()
  expect(await read()).toBe(0)
  pipe.pumpRelay()
  expect(await read()).toBe(0)
})

test("an ask for the returned writer's bytes wakes the pipe once, not on every read", async () => {
  const { kernel, target, pipe, openWriter, read } = await fifoAtItsEnd()
  const writer = await openWriter()
  writer.tryWrite([new TextEncoder().encode("a")])
  expect(await read()).toBe(AGAIN)
  const { wake } = pipe.sharedHandle()
  const before = Atomics.load(wake, 0)
  for (let n = 0; n < 3; n++) expect(await read()).toBe(AGAIN)
  expect(Atomics.load(wake, 0)).toBe(before)
  // So a read that waits does wait: nothing but the relay can end it.
  const canceled = new AbortController()
  const waiting = kernel.serviceIO(target, new Uint8Array(8), canceled.signal)
  await new Promise((resolve) => setTimeout(resolve, 0))
  canceled.abort()
  expect(await waiting.catch((error: unknown) => error)).toMatchObject({ errno: Errno.ECANCELED })
})

test("a read that waits gets the returned writer's bytes", async () => {
  const { pipe, kernel, target, openWriter } = await fifoAtItsEnd()
  const writer = await openWriter()
  writer.tryWrite([new TextEncoder().encode("late")])
  writer.close()
  const bytes = new Uint8Array(8)
  const waiting = kernel.serviceIO(target, bytes, new AbortController().signal)
  // Its first attempt meets the earlier end.
  await new Promise((resolve) => setTimeout(resolve, 0))
  pipe.pumpRelay()
  expect(await waiting).toBe(4)
  expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("late")
})

test("poll reports no hangup while the returned writer is open", async () => {
  const { pipe, openWriter, read, poll } = await fifoAtItsEnd()
  const { READABLE, HANGUP } = EndpointReadiness
  const atEnd = { bits: READABLE | HANGUP, nbytes: 0 }
  expect(await poll()).toEqual(atEnd)
  const writer = await openWriter()
  // The relay has not run since, so the delivery still stands at the earlier end.
  expect(await poll()).toEqual({ bits: 0, nbytes: 0 })
  writer.tryWrite([new TextEncoder().encode("ab")])
  expect(await poll()).toEqual({ bits: READABLE, nbytes: 2 })
  writer.close()
  expect(await poll()).toEqual({ bits: READABLE | HANGUP, nbytes: 2 })
  expect(await read()).toBe(AGAIN)
  pipe.pumpRelay()
  expect(await read()).toBe("ab")
  expect(await poll()).toEqual(atEnd)
})

test("a wait for bytes goes on while the returned writer has written nothing", async () => {
  const { end, openWriter } = await fifoAtItsEnd()
  const writer = await openWriter()
  let readable = false
  const waiting = end.waitReadable().then(() => (readable = true))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(readable).toBe(false)
  writer.tryWrite([new TextEncoder().encode("a")])
  await waiting
})
