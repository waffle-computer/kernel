import { describe, expect, test } from "bun:test"
import { EAGAIN, SUCCESS } from "../core/control/errno.js"
import { describeResource, type Stream } from "../core/descriptors.js"
import { transferDirect } from "../proc/abi/transfer.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { attachPipeEndpoint, PipeEndpoint } from "../proc/pipes.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import type { VfsConnection } from "../vfs/runtime-bridge.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import { PipeRealm, type PipePausePoint } from "./fixtures/pipe-interleave.js"
import {
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  relayLanePreview1,
} from "./fixtures/relay-lane-ops.js"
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
// The transfer acts on one of the two pipes, once. A transfer that had to sleep stays on the pipe
// it started on.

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
  install(lane.wasi.descriptors, { wake: lanes.wake, checkActive() {}, interrupted: () => false })
  return lane
}

/** Sleep this thread, where the kernel's Worker runs on, until `done`. */
function waitHere(done: () => boolean): void {
  const word = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + HANG_CAP_MS
  while (!done()) {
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

describe("a pipe end of this image", () => {
  test(
    "a read refused because the end is gone takes the replacement's bytes",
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
            waitHere(() => !end.live)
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
    "a write refused because the end is gone goes to the replacement once",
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
            waitHere(() => !end.live)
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
    "a transfer on an end that another descriptor keeps open acts on the old pipe",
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

  test(
    "a blocked read keeps its pipe after another thread replaces the descriptor",
    () =>
      withRelayLanes(async (lanes) => {
        const a = await siblingLane(lanes, lanes.sharedFs.connectSibling(lanes.identity))
        const controller = lanes.servedPipe()
        let waits = 0
        let onWait = () => {}
        const attached = attachPipeEndpoint(controller.retain(PIPE_PID, "read").handle(), {
          sharedDirectoryWake: true,
          checkActive: () => {
            waits++
            onWait()
          },
        })
        const writer = controller.retain(PIPE_PID, "write")
        try {
          const replacement = await mappedPipe(lanes)
          const [read] = lanes.a.wasi.descriptors.addPipe(
            describeResource(attached),
            describeResource(writer),
            { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
          )
          await warmPipe(lanes, read)
          onWait = () => {
            if (waits === 2) {
              expect(a.wasi.descriptors.dupTo(replacement.read, read, false)).toBe(read)
              // Give the kernel's Worker time to let go of the end, if it is going to.
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
            }
            if (waits === 2) expect(writer.tryWrite([new TextEncoder().encode(OLD)])).toBe(3)
            if (waits > 6) throw new Error("the read never saw the old pipe's bytes")
          }
          waits = 1
          const view = new DataView(lanes.a.memory.buffer)
          view.setUint32(64, BUFFER, true)
          view.setUint32(68, 16, true)
          expect(lanes.a.call("fd_read", read, 64, 1, 96)).toBe(SUCCESS)
          expect(view.getUint32(96, true)).toBe(OLD.length)
        } finally {
          a.dispose()
        }
      }, ADOPTING),
    TEST_CAP_MS,
  )
})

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

  test("a refused read took nothing", () => {
    const { pipe, reader, unread } = halfFull()
    pipe.revoke(1)
    expect(transferDirect(host, false, reader, new Uint8Array(HALF))).toBeUndefined()
    expect(unread()).toBe(HALF)
  })
})
