import { expect, test } from "bun:test"
import { PipeReturns } from "../browser/process-broker/pipes/returns.js"
import { ServedPipes } from "../browser/process-broker/pipes/served.js"
import { PipeDirection } from "../core/slot-kind.js"
import { OwnPipeBuffers } from "../proc/pipe/own-buffers.js"
import { SharedPipe } from "../proc/pipe/shared-pipe.js"
import { servesUse } from "../proc/pipe/reuse.js"
import { PipeController, PipePublicationRegistry } from "../proc/pipes.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import { Errno } from "../vfs/errno.js"
import { RelayLaneOp } from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  eventually,
  LANES_ROOT,
  PIPE_PID,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type PipeProgram,
  type ReadResult,
  type RelayLanes,
  type RelayPipe,
} from "./fixtures/relay-lanes.js"

// A close waits until the kernel released the end, and the page returns the buffer of a closed pipe
// to the program that made it. Here both meet: the page itself makes the last release, and the same
// buffer then serves the program's next pipe.

const END_OF_FILE = 0
const CLOSED = { errno: 0 }
const LIMITS = { capacity: 64, maxWriters: 4, maxReaders: 4 }

/** The lanes' process, which uses the buffers of its closed pipes again, and the page's side. */
function reusingProgram() {
  const registry = new PipePublicationRegistry()
  registry.registerProcess(PIPE_PID)
  const returns = new PipeReturns()
  returns.imageMapped(LANES_ROOT, {}, PIPE_PID)
  const retired: string[] = []
  const broker = new WorkerPipeBroker({
    returns,
    forward: { register() {}, retire: (_root, id) => void retired.push(id) },
  })
  const buffers = new OwnPipeBuffers({ registry, limit: Infinity })
  const program: PipeProgram = {
    broker,
    open: () => new PipeController({ ...LIMITS, registry, buffers, relay: "manual" }),
  }
  /** The process owner drops pipe `id` once the page retired it. */
  const ownerDrops = async (id: string) => {
    await eventually(() => retired.includes(id), true)
    returns.ownerRetired(id)
  }
  return { program, broker, retired, ownerDrops }
}

/** The process's next pipe is in the buffer of `old`, and moves bytes and ends as a new one does. */
async function servesNextPipe({ a, b, pipe }: RelayLanes, old: RelayPipe): Promise<RelayPipe> {
  const before = old.controller.sharedHandle()
  await eventually(() => servesUse(before), false)
  const next = pipe()
  const after = next.controller.sharedHandle()
  expect(after.buffer).toBe(before.buffer)
  expect(after.id).not.toBe(before.id)
  expect(writeText(a, next.write, "new")).toBe(0)
  await eventually(() => tryReadA(a, next.read), "new")
  expect(await b.run(RelayLaneOp.CLOSE, next.write)).toEqual(CLOSED)
  expect(tryReadA(a, next.read)).toBe(END_OF_FILE)
  return next
}

test(
  "a pipe stays open for its other descriptor, and its buffer is used again after the last close",
  async () => {
    const { program, retired, ownerDrops } = reusingProgram()
    await withRelayLanes(
      async (lanes) => {
        const { a, b } = lanes
        const pipe = lanes.pipe()
        const { id } = pipe.controller.sharedHandle()
        const copy = a.wasi.descriptors.dup(pipe.write)
        expect(await b.run(RelayLaneOp.CLOSE, pipe.write)).toEqual(CLOSED)
        expect(lanes.releasedEnds).toEqual([])
        expect(writeText(a, copy, "old")).toBe(0)
        await eventually(() => tryReadA(a, pipe.read), "old")

        expect(await b.run(RelayLaneOp.CLOSE, copy)).toEqual(CLOSED)
        expect(tryReadA(a, pipe.read)).toBe(END_OF_FILE)
        expect(retired).toEqual([])
        expect(await b.run(RelayLaneOp.CLOSE, pipe.read)).toEqual(CLOSED)
        // The page released both ends, so the kernel never mapped the pipe and holds nothing back.
        expect(lanes.releasedEnds).toEqual([id, id])
        expect(lanes.mapped).toEqual([])
        await ownerDrops(id)
        await servesNextPipe(lanes, pipe)
        expect(lanes.faults).toEqual([])
      },
      { program },
    )
  },
  TEST_CAP_MS,
)

test(
  "a pipe whose notice arrives with its last release waiting is returned only after that release",
  async () => {
    const { program, broker, retired, ownerDrops } = reusingProgram()
    await withRelayLanes(
      async (lanes) => {
        const { a, b } = lanes
        const { deliver } = lanes.holdNotices()
        const pipe = lanes.pipe()
        const reader = pipe.controller.retain(PIPE_PID, PipeDirection.READ)
        const received = reader.handle()
        reader.close()
        expect(a.call("fd_close", pipe.read)).toBe(0)
        let returned = false
        const closed = b.run(RelayLaneOp.CLOSE, pipe.write).finally(() => (returned = true))
        await eventually(() => lanes.releasedEnds.includes(received.id), true)
        await blockedWindow()
        expect(returned).toBe(false)
        expect(servesUse(received)).toBe(true)

        deliver()
        expect(await closed).toEqual(CLOSED)
        await ownerDrops(received.id)
        const next = await servesNextPipe(lanes, pipe)
        // A handle of the old pipe that arrives now finds it closed, and leaves the new one alone.
        expect(broker.attach(received, LANES_ROOT).closed).toBe(true)
        expect(retired).toEqual([received.id])
        expect(broker.sharedHandle(next.controller.sharedHandle().id)).toBeDefined()
        expect(lanes.faults).toEqual([])
      },
      { program },
    )
  },
  TEST_CAP_MS,
)

test(
  "a close under another thread's read returns at once, and the buffer comes back after the read",
  async () => {
    const { program, retired, ownerDrops } = reusingProgram()
    await withRelayLanes(
      async (lanes) => {
        const { b } = lanes
        const pipe = lanes.pipe()
        const { id } = pipe.controller.sharedHandle()
        const { lane: c } = await lanes.laneOfA()
        const read = b.run<ReadResult>(RelayLaneOp.READ, pipe.read, { count: 16 })
        await eventually(() => lanes.mapped.includes(id), true)
        await blockedWindow()
        expect(await c.run(RelayLaneOp.CLOSE, pipe.read)).toEqual(CLOSED)
        expect(retired).toEqual([])
        expect(await c.run(RelayLaneOp.CLOSE, pipe.write)).toEqual(CLOSED)
        expect(await read).toEqual({ errno: 0, text: "" })
        await ownerDrops(id)
        await servesNextPipe(lanes, pipe)
        // The kernel mapped this pipe, so its buffer came back only once it let go of it.
        expect(lanes.unmapped).toContain(id)
        expect(lanes.faults).toEqual([])
      },
      { program },
    )
  },
  TEST_CAP_MS,
)

test("a late release for a retired pipe leaves the pipe that has its buffer now alone", async () => {
  const { program, broker, ownerDrops } = reusingProgram()
  const served = new ServedPipes(broker, { rootOf: () => LANES_ROOT, noticesArrived: () => true })
  const open = () => {
    const controller = program.open()
    const reader = controller.retain(PIPE_PID, PipeDirection.READ)
    const writer = controller.retain(PIPE_PID, PipeDirection.WRITE)
    broker.attach(reader.handle(), LANES_ROOT)
    return { reader, writer, handle: writer.handle() }
  }
  const first = open()
  const { id: pipeId, pid, mode, slot, incarnation } = first.handle
  const reservation = { pipeId, pid, mode, slot, incarnation }
  first.reader.close()
  expect(await served.release(reservation, LANES_ROOT)).toBe(true)
  await ownerDrops(pipeId)
  const next = open()
  expect(next.handle.buffer).toBe(first.handle.buffer)
  expect(await served.release(reservation, LANES_ROOT)).toBeUndefined()
  expect(next.writer.tryWrite([new Uint8Array(1)])).toBe(1)
  broker.dispose()
})

test("of two waiting requests for a pipe's last reference, only the first releases it", async () => {
  const { program, broker, retired } = reusingProgram()
  const served = new ServedPipes(broker, { rootOf: () => LANES_ROOT, noticesArrived: () => false })
  const controller = program.open()
  const reader = controller.retain(PIPE_PID, PipeDirection.READ)
  const handle = controller.retain(PIPE_PID, PipeDirection.WRITE).handle()
  const { id: pipeId, pid, mode, slot, incarnation } = handle
  const reservation = { pipeId, pid, mode, slot, incarnation }
  reader.close()
  const requests = [1, 2].map(() => served.release(reservation, LANES_ROOT))
  // Both wait for the pipe's notice, so both go on once it is attached.
  broker.attach(handle, LANES_ROOT)
  served.attached(pipeId)
  expect(await Promise.all(requests)).toEqual([true, undefined])
  await eventually(() => retired.length > 0, true)
  expect(retired).toEqual([pipeId])
  broker.dispose()
})

test.each([LANES_ROOT + 1, LANES_ROOT, undefined])(
  "a waiting release checks attachment root %p before dropping the reservation",
  async (root) => {
    const { program, broker } = reusingProgram()
    const served = new ServedPipes(broker, {
      rootOf: () => LANES_ROOT,
      noticesArrived: () => false,
    })
    const controller = program.open()
    const reader = controller.retain(PIPE_PID, PipeDirection.READ)
    try {
      const shared = new SharedPipe(controller.sharedHandle())
      const reservation = shared.reserve(PIPE_PID, PipeDirection.WRITE)
      const { pipeId, pid, mode, slot, incarnation } = reservation
      const pending = served.release(reservation, LANES_ROOT)
      broker.attach(reader.handle(), root)
      served.attached(pipeId)
      if (root === LANES_ROOT + 1) {
        await expect(pending).rejects.toMatchObject({ errno: Errno.ENOTSUP })
        expect(shared.holds(pid, mode, slot, incarnation)).toBe(true)
        shared.release(reservation)
        return
      }
      expect(await pending).toBe(true)
      expect(shared.holds(pid, mode, slot, incarnation)).toBe(false)
    } finally {
      reader.close()
      broker.dispose()
      controller.dispose()
    }
  },
)
