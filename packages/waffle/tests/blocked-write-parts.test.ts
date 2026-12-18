import { expect, test } from "bun:test"
import { SUCCESS } from "../core/control/errno.js"
import { describeResource } from "../core/descriptors.js"
import { RIGHT_FD_READ, RIGHT_FD_SEEK, RIGHT_FD_WRITE } from "../core/rights.js"
import { O_CREAT } from "../core/wasi/preview1-flags.js"
import { readStream, writeStream } from "../core/wasi/stream-transfer.js"
import { attachPipeEndpoint, type PipeEndpoint } from "../proc/pipes.js"
import { DirectPipeCache, NEEDS_HOLD } from "../vfs/wasi/direct-pipe-cache.js"
import { createKernelLane } from "./fixtures/kernel-lane.js"
import { spawnKeeping } from "./fixtures/endpoint-export-harness.js"
import {
  openLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  relayLanePreview1,
} from "./fixtures/relay-lane-ops.js"
import {
  PIPE_PID,
  TEST_CAP_MS,
  warmPipe,
  withRelayLanes,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

// A blocking `fd_write` larger than the pipe's room goes in parts. Once the first part moved, the
// call can't start again on another descriptor, so the kernel holds the descriptor before that.

const IOVEC = 64
const COUNT_OUT = 96
const BUFFER = 4096
const CAPACITY = 64
const LENGTH = 300
/** The attempts of a call that never finishes. Each attempt runs `checkActive` first. */
const MAX_ATTEMPTS = 64
const bytes = Uint8Array.from({ length: LENGTH }, (_, index) => (index * 7) & 0xff)

/** Two buffers, so that a part ends inside the second one. */
function writeBytes(memory: WebAssembly.Memory, write: (iovec: number, count: number) => number) {
  const first = 100
  new Uint8Array(memory.buffer).set(bytes, BUFFER)
  const view = new DataView(memory.buffer)
  view.setUint32(IOVEC, BUFFER, true)
  view.setUint32(IOVEC + 4, first, true)
  view.setUint32(IOVEC + 8, BUFFER + first, true)
  view.setUint32(IOVEC + 12, LENGTH - first, true)
  expect(write(IOVEC, 2)).toBe(SUCCESS)
  return view.getUint32(COUNT_OUT, true)
}

function readInto(end: PipeEndpoint, received: number[]): void {
  const chunk = new Uint8Array(CAPACITY)
  const count = end.tryRead([chunk])
  for (let index = 0; index < count; index++) received.push(chunk[index]!)
}

/** A pipe end of lane A with room for `CAPACITY` bytes, and the reader it feeds. */
function smallPipe(lanes: RelayLanes, checkActive: () => void) {
  const controller = lanes.servedPipe()
  const own = attachPipeEndpoint(controller.retain(PIPE_PID, "write").handle(), { checkActive })
  const far = controller.retain(PIPE_PID + 1, "read")
  const [, write] = lanes.a.wasi.descriptors.addPipe(describeResource(far), describeResource(own), {
    readBase: PIPE_READ_RIGHTS,
    writeBase: PIPE_WRITE_RIGHTS,
  })
  return { own: own as PipeEndpoint, far, write }
}

function siblingOf(lanes: RelayLanes) {
  const connection = { client: lanes.sharedFs.connectSibling(lanes.identity), dispose() {} }
  return createKernelLane(connection, relayLanePreview1(), { sibling: true })
}

test(
  "a write in parts stays on its pipe after another thread replaces the descriptor",
  () =>
    withRelayLanes(
      async (lanes) => {
        const received: number[] = []
        let attempts = 0
        let step = () => {}
        const { far, write } = smallPipe(lanes, () => {
          if (++attempts > MAX_ATTEMPTS) throw new Error("the call never finished")
          step()
        })
        await warmPipe(lanes, write)
        const replacement = lanes.pipe()
        const other = lanes.a.wasi.descriptors.get(replacement.read)!.resource as PipeEndpoint
        const sibling = siblingOf(lanes)
        try {
          let replaced = false
          step = () => {
            // Nothing moves before the kernel holds the descriptor.
            expect(lanes.aRequests.length).toBe(1)
            if (replaced) return readInto(far, received)
            const moved = far.readiness().nbytes
            if (moved === 0) return
            expect(moved).toBe(CAPACITY)
            expect(sibling.wasi.descriptors.dupTo(replacement.write, write, false)).toBe(write)
            replaced = true
            readInto(far, received)
          }
          lanes.aRequests.length = 0
          const count = writeBytes(lanes.a.memory, (iovec, iovecs) =>
            lanes.a.call("fd_write", write, iovec, iovecs, COUNT_OUT),
          )
          expect(replaced).toBe(true)
          expect(count).toBe(LENGTH)
          while (received.length < LENGTH) readInto(far, received)
          expect(received).toEqual(Array.from(bytes))
          expect(other.readiness().nbytes).toBe(0)
        } finally {
          sibling.dispose()
        }
      },
      { fifos: true },
    ),
  TEST_CAP_MS,
)

test(
  "a write whose descriptor is replaced before its first part goes to the replacement only",
  () =>
    withRelayLanes(
      async (lanes) => {
        const { own, far, write } = smallPipe(lanes, () => {})
        const file = openLane(lanes.a, "replacement", {
          oflags: O_CREAT,
          rights: RIGHT_FD_READ | RIGHT_FD_WRITE | RIGHT_FD_SEEK,
        })
        expect(file.errno).toBe(SUCCESS)
        await warmPipe(lanes, write)
        const sibling = siblingOf(lanes)
        try {
          const writeWhole = own.writeWhole.bind(own)
          own.writeWhole = (chunks) => {
            const result = writeWhole(chunks)
            expect(sibling.wasi.descriptors.dupTo(file.fd, write, false)).toBe(write)
            return result
          }
          const count = writeBytes(lanes.a.memory, (iovec, iovecs) =>
            lanes.a.call("fd_write", write, iovec, iovecs, COUNT_OUT),
          )
          expect(count).toBe(LENGTH)
          expect(far.readiness().nbytes).toBe(0)
          const written = await lanes.sharedFs.readFile("/replacement")
          expect(Array.from(written!)).toEqual(Array.from(bytes))
        } finally {
          sibling.dispose()
        }
      },
      { fifos: true },
    ),
  TEST_CAP_MS,
)

test.each([
  ["threads moves nothing before the kernel holds the descriptor", true],
  ["no threads asks for no hold", false],
])(
  "a write in parts to an inherited pipe in a program with %s",
  (_, threaded) =>
    withRelayLanes(async (lanes) => {
      const { read, write } = lanes.pipe()
      const reader = lanes.a.wasi.descriptors.get(read)!.resource as PipeEndpoint
      const child = await spawnKeeping(lanes.sharedFs, lanes.identity, write)
      const connection = lanes.sharedFs.connect(child.identity)
      const lane = createKernelLane({ client: connection, dispose() {} }, relayLanePreview1(), {
        sibling: true,
      })
      const received: number[] = []
      const install = await lane.fs.relayedEndpoints()
      install(lane.wasi.descriptors, {
        wake: lanes.wake,
        interrupted: () => false,
        threaded,
        checkActive: () => readInto(reader, received),
      })
      const direct: unknown[] = []
      const cache = DirectPipeCache.prototype as { tryIo(...call: unknown[]): unknown }
      const { tryIo } = cache
      cache.tryIo = function (this: DirectPipeCache, ...call) {
        const result = Reflect.apply(tryIo, this, call)
        direct.push(result, reader.readiness().nbytes)
        return result
      }
      try {
        expect(connection.initialPipeMaps?.some((map) => map.fd === child.slot)).toBe(true)
        const count = writeBytes(lane.memory, (iovec, iovecs) =>
          lane.call("fd_write", child.slot, iovec, iovecs, COUNT_OUT),
        )
        expect(count).toBe(LENGTH)
        // The first attempt's result, then what it left in the pipe.
        expect(direct.slice(0, 2)).toEqual(threaded ? [NEEDS_HOLD, 0] : [CAPACITY, CAPACITY])
        while (received.length < LENGTH) readInto(reader, received)
        expect(received).toEqual(Array.from(bytes))
      } finally {
        cache.tryIo = tryIo
        lane.dispose()
        await child.release()
      }
    }),
  TEST_CAP_MS,
)

test(
  "a blocking transfer on a ready pipe in a program with threads parks for a stop first",
  () =>
    withRelayLanes(async ({ a, pipe }) => {
      const ends = pipe()
      const table = a.wasi.descriptors
      const reader = table.get(ends.read)!
      const writer = table.get(ends.write)!
      const source = reader.resource as PipeEndpoint
      const queued: number[] = []
      const parkIfJobStopped = () => void queued.push(source.readiness().nbytes ?? 0)
      const caller = { fs: a.fs, threaded: true, parkIfJobStopped }
      const chunks = [new Uint8Array(1)]
      expect(writeStream(caller, table, writer, writer.resource as PipeEndpoint, chunks)).toBe(1)
      expect(readStream(caller, table, reader, source, chunks)).toBe(1)
      // What the pipe held at each check: nothing before the write, and its byte before the read.
      expect(queued).toEqual([0, 1])
    }),
  TEST_CAP_MS,
)
