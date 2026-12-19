import { describe, expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import { forgetHandlerError, recordHandlerError } from "../core/control/handler-error.js"
import type { Stream } from "../core/descriptors.js"
import { DescriptorSlotChanged } from "../core/relay/endpoint.js"
import { transferDirect } from "../proc/abi/transfer.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { PipeEndpoint } from "../proc/pipes.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import type { VfsConnection } from "../vfs/runtime-bridge.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { PipeRealm, type PipePausePoint } from "./fixtures/pipe-interleave.js"
import { relayLanePreview1 } from "./fixtures/relay-lane-ops.js"
import {
  HANG_CAP_MS,
  PIPE_PID,
  TEST_CAP_MS,
  tryReadStream,
  warmPipe,
  withRelayLanes,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

// Thread B looks a pipe end up, and thread A puts another pipe at its number before B's transfer.
// The transfer acts on one of the two pipes, once.

const BUFFER = 2048
/** Lane A adopts the pipe ends another lane puts in its table, as a program's threads do. */
const ADOPTING = { fifos: true }
const OLD = "old"
const NEW = "new"

interface Thread {
  readonly lane: KernelLane
  readonly read: (fd: number) => number | string
  readonly write: (fd: number, text: string) => number
  readonly sigpipes: () => number
}

/** A thread of the lanes' process whose `runtime_proc` calls run in this realm. */
function threadOn(lane: KernelLane): Thread {
  let sigpipes = 0
  const abi = new ProcessABI({
    pid: PIPE_PID,
    processIdentity: { pid: PIPE_PID, parentPid: 0 },
    memory: lane.memory,
    descriptors: lane.wasi.descriptors,
    fs: lane.fs,
    service: {} as ProcessService,
    signals: workerProcessState(createWorkerProcessTransport()).signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
    raiseSigpipe: () => sigpipes++,
  })
  return {
    lane,
    read: (fd) => {
      const count = abi.imports.read!(fd, BUFFER, 16)
      const bytes = new Uint8Array(lane.memory.buffer, BUFFER, Math.max(count, 0))
      return count > 0 ? new TextDecoder().decode(bytes) : count
    },
    write: (fd, text) => {
      const { written } = new TextEncoder().encodeInto(
        text,
        new Uint8Array(lane.memory.buffer, BUFFER, 64),
      )
      return abi.imports.write!(fd, BUFFER, written)
    },
    sigpipes: () => sigpipes,
  }
}

/**
 * A pipe the kernel has mapped. The page that serves it the map runs on this thread, so a test that
 * waits here for the kernel must have it mapped first.
 */
async function mappedPipe(lanes: RelayLanes): Promise<ReturnType<RelayLanes["pipe"]>> {
  const pipe = lanes.pipe()
  await warmPipe(lanes, pipe.read)
  return pipe
}

async function siblingLane(lanes: RelayLanes, client: VfsConnection): Promise<KernelLane> {
  const lane = createKernelLane({ client, dispose() {} }, relayLanePreview1(), { sibling: true })
  const install = await lane.fs.relayedEndpoints()
  install(lane.wasi.descriptors, {
    wake: lanes.wake,
    checkActive() {},
    interrupted: () => false,
    threaded: true,
  })
  return lane
}

/** Sleep this thread, where the kernel's Worker runs on, until the kernel let go of `end`. */
function waitUntilGone(end: PipeEndpoint): void {
  const word = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + HANG_CAP_MS
  while (end.live) {
    if (Date.now() >= deadline) throw new Error("the kernel did not release the pipe end")
    Atomics.wait(word, 0, 0, 1)
  }
}

const ownEnd = (lane: KernelLane, fd: number): PipeEndpoint => {
  const { resource } = lane.wasi.descriptors.get(fd)!
  if (!(resource instanceof PipeEndpoint)) throw new Error("not a pipe end of this image")
  return resource
}

/** Run `before` in the next transfer on `end`, after the lookup and before the first byte. */
function beforeTransfer(end: PipeEndpoint, before: () => void): void {
  const read = end.tryRead.bind(end)
  const write = end.tryWrite.bind(end)
  let ran = false
  const once = () => {
    if (ran) return
    ran = true
    before()
  }
  end.tryRead = (chunks) => {
    once()
    return read(chunks)
  }
  end.tryWrite = (chunks) => {
    once()
    return write(chunks)
  }
}

test(
  "a read on this image's pipe end refused because the end is gone takes the replacement's bytes",
  () =>
    withRelayLanes(async (lanes) => {
      const b = threadOn(lanes.a)
      const a = await siblingLane(lanes, lanes.sharedFs.connectSibling(lanes.identity))
      try {
        const old = await mappedPipe(lanes)
        const replacement = await mappedPipe(lanes)
        const spare = lanes.a.wasi.descriptors.dup(old.write)
        expect(b.write(old.write, OLD)).toBe(OLD.length)
        expect(b.write(replacement.write, NEW)).toBe(NEW.length)
        const end = ownEnd(lanes.a, old.read)
        beforeTransfer(end, () => {
          expect(a.wasi.descriptors.dupTo(replacement.read, old.read, false)).toBe(old.read)
          waitUntilGone(end)
        })
        expect(b.read(old.read)).toBe(NEW)
        expect(tryReadStream(ownEnd(lanes.a, replacement.read) as Stream)).toBe(-EAGAIN)
        expect(spare).toBeGreaterThan(0)
      } finally {
        a.dispose()
      }
    }, ADOPTING),
  TEST_CAP_MS,
)

test(
  "a write on this image's pipe end refused because the end is gone goes to the replacement once",
  () =>
    withRelayLanes(async (lanes) => {
      const b = threadOn(lanes.a)
      const a = await siblingLane(lanes, lanes.sharedFs.connectSibling(lanes.identity))
      try {
        const old = await mappedPipe(lanes)
        const replacement = await mappedPipe(lanes)
        const end = ownEnd(lanes.a, old.write)
        beforeTransfer(end, () => {
          expect(a.wasi.descriptors.dupTo(replacement.write, old.write, false)).toBe(old.write)
          waitUntilGone(end)
        })
        expect(b.write(old.write, NEW)).toBe(NEW.length)
        expect(b.read(replacement.read)).toBe(NEW)
        expect(b.read(replacement.read)).toBe(-EAGAIN)
        // Every writer of the old pipe is gone and nothing was written to it.
        expect(b.read(old.read)).toBe(0)
        expect(b.sigpipes()).toBe(0)
      } finally {
        a.dispose()
      }
    }, ADOPTING),
  TEST_CAP_MS,
)

test(
  "a transfer on this image's pipe end that another descriptor keeps open acts on the old pipe",
  () =>
    withRelayLanes(async (lanes) => {
      const b = threadOn(lanes.a)
      const a = await siblingLane(lanes, lanes.sharedFs.connectSibling(lanes.identity))
      try {
        const old = await mappedPipe(lanes)
        const replacement = await mappedPipe(lanes)
        expect(a.wasi.descriptors.dup(old.write)).toBeGreaterThan(0)
        beforeTransfer(ownEnd(lanes.a, old.write), () =>
          expect(a.wasi.descriptors.dupTo(replacement.write, old.write, false)).toBe(old.write),
        )
        expect(b.write(old.write, OLD)).toBe(OLD.length)
        expect(b.read(old.read)).toBe(OLD)
        expect(b.read(replacement.read)).toBe(-EAGAIN)
      } finally {
        a.dispose()
      }
    }, ADOPTING),
  TEST_CAP_MS,
)

describe("a pipe end of another image", () => {
  for (const direction of ["read", "write"] as const) {
    test(
      `a ${direction} refused by the kernel acts on the replacement once`,
      () =>
        withRelayLanes(async (lanes) => {
          const a = threadOn(lanes.a)
          const lane = await siblingLane(lanes, lanes.sharedFs.connectSibling(lanes.identity))
          const b = threadOn(lane)
          try {
            const old = await mappedPipe(lanes)
            const replacement = await mappedPipe(lanes)
            if (direction === "read") {
              expect(a.write(old.write, OLD)).toBe(OLD.length)
              expect(a.write(replacement.write, NEW)).toBe(NEW.length)
            }
            const fd = old[direction]
            expect(lane.wasi.descriptors.get(fd)).toBeDefined()
            const { client } = lane.fs
            const invoke = client.invokeSync.bind(client)
            let requests = 0
            client.invokeSync = (opcode, ...rest) => {
              if (opcode === VfsOpcode.ENDPOINT_IO && requests++ === 0) {
                expect(lanes.a.wasi.descriptors.dupTo(replacement[direction], fd, false)).toBe(fd)
              }
              return invoke(opcode, ...rest)
            }
            if (direction === "read") {
              expect(b.read(fd)).toBe(NEW)
            } else {
              expect(b.write(fd, NEW)).toBe(NEW.length)
              expect(a.read(replacement.read)).toBe(NEW)
              expect(a.read(replacement.read)).toBe(-EAGAIN)
              expect(b.sigpipes()).toBe(0)
            }
            expect(requests).toBeGreaterThanOrEqual(1)
          } finally {
            lane.dispose()
          }
        }, ADOPTING),
      TEST_CAP_MS,
    )
  }
})

describe("a transfer whose end goes away inside it", () => {
  const CAPACITY = 8192
  const HALF = CAPACITY / 2
  const host = { fs: {} as never }

  const halfFull = () => {
    const realm = new PipeRealm()
    const pipe = new realm.pipes.PipeController({ capacity: CAPACITY, relay: "manual" })
    const reader = pipe.retain(1, "read")
    const writer = pipe.retain(2, "write")
    expect(writer.tryWrite([new Uint8Array(HALF)])).toBe(HALF)
    return { realm, pipe, reader, writer, unread: () => reader.readiness().nbytes }
  }

  for (const point of ["write.loaded", "write.reserved", "write.copied"] as PipePausePoint[]) {
    test(`a partial write refused at ${point} wrote nothing`, () => {
      const { realm, pipe, writer, unread } = halfFull()
      realm.pause(point, () => pipe.revoke(2))
      const bytes = new Uint8Array(CAPACITY)
      expect(transferDirect(host, true, writer, bytes)).toBeUndefined()
      expect(realm.settled).toBe(true)
      expect(unread()).toBe(HALF)
    })
  }

  test("a partial write that was published returns its count", () => {
    const { pipe, writer, unread } = halfFull()
    const bytes = new Uint8Array(CAPACITY)
    expect(transferDirect(host, true, writer, bytes)).toBe(HALF)
    expect(unread()).toBe(CAPACITY)
    pipe.revoke(2)
    expect(transferDirect(host, true, writer, bytes)).toBeUndefined()
    expect(unread()).toBe(CAPACITY)
  })

  test("an error that left the SIGPIPE handler is not taken for a replaced descriptor", () => {
    const { pipe, writer } = halfFull()
    pipe.revoke(1)
    // What an import the handler called may throw, as the dispatcher records and rethrows it.
    const error = new DescriptorSlotChanged()
    let handlers = 0
    const raiseSigpipe = () => {
      handlers++
      recordHandlerError(error)
      throw error
    }
    try {
      let thrown: unknown
      try {
        transferDirect({ ...host, raiseSigpipe }, true, writer, new Uint8Array(1))
      } catch (caught) {
        thrown = caught
      }
      expect(thrown).toBe(error)
      expect(handlers).toBe(1)
    } finally {
      forgetHandlerError()
    }
  })

  test("a refused read took nothing", () => {
    const { pipe, reader } = halfFull()
    const other = pipe.retain(3, "read")
    pipe.revoke(1)
    expect(transferDirect(host, false, reader, new Uint8Array(HALF))).toBeUndefined()
    expect(other.readiness().nbytes).toBe(HALF)
  })
})
