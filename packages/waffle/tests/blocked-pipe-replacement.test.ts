import { expect, test } from "bun:test"
import { EINTR, SUCCESS } from "../core/control/errno.js"
import { describeResource } from "../core/descriptors.js"
import { ExecutionUnwind } from "../core/unwind.js"
import { attachPipeEndpoint, type PipeEndpoint } from "../proc/pipes.js"
import { createKernelLane, type KernelLane } from "./fixtures/kernel-lane.js"
import {
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  relayLanePreview1,
} from "./fixtures/relay-lane-ops.js"
import {
  PIPE_PID,
  TEST_CAP_MS,
  eventually,
  warmPipe,
  withRelayLanes,
} from "./fixtures/relay-lanes.js"

// Thread B sleeps in `fd_read` or `fd_write` on a pipe end, and thread A puts another pipe at its
// number. Linux holds the file for the whole call, so B finishes on the pipe it started on.

const BUFFER = 2048
const IOVEC = 64
const COUNT_OUT = 96
const CAPACITY = 64
/** The attempts of a call that never finishes. Each attempt runs `checkActive` first. */
const MAX_ATTEMPTS = 8

const calls = (["read", "write"] as const).flatMap((direction) => [
  { direction, startsLate: false, thread: "another thread" },
  { direction, startsLate: true, thread: "the program's first other thread, started meanwhile," },
])
for (const { direction, startsLate, thread } of calls) {
  test(
    `a blocked fd_${direction} stays on its pipe after ${thread} replaces the descriptor`,
    () =>
      withRelayLanes(
        async (lanes) => {
          const controller = lanes.servedPipe()
          let attempts = 0
          let replace = () => {}
          const seen: unknown[] = []
          const own = attachPipeEndpoint(controller.retain(PIPE_PID, direction).handle(), {
            checkActive: () => {
              attempts++
              // The call's one request is the hold it takes once it has waited a while.
              if (lanes.aRequests.length > 0) replace()
              if (attempts > MAX_ATTEMPTS) throw new Error("the call never finished")
            },
          })
          const far = controller.retain(PIPE_PID + 1, direction === "read" ? "write" : "read")
          const near = direction === "read" ? { read: own, write: far } : { read: far, write: own }
          const { descriptors } = lanes.a.wasi
          const [read, write] = descriptors.addPipe(
            describeResource(near.read),
            describeResource(near.write),
            { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
          )
          await warmPipe(lanes, direction === "read" ? read : write)
          const replacement = lanes.pipe()
          await warmPipe(lanes, replacement.read)
          // A read that moved to the replacement would return these bytes.
          const other = lanes.a.wasi.descriptors.get(replacement.write)!.resource as PipeEndpoint
          expect(other.tryWrite([new TextEncoder().encode("new!")])).toBe(4)
          let sibling: KernelLane | undefined
          const startThread = () => {
            sibling = createKernelLane(
              { client: lanes.sharedFs.connectSibling(lanes.identity), dispose() {} },
              relayLanePreview1(),
              { sibling: true },
            )
            return sibling
          }
          if (!startsLate) startThread()
          try {
            const fd = direction === "read" ? read : write
            if (direction === "write")
              expect(own.tryWrite([new Uint8Array(CAPACITY)])).toBe(CAPACITY)
            replace = () => {
              replace = () => {}
              const { descriptors: shared } = (sibling ?? startThread()).wasi
              seen.push(shared.dupTo(replacement[direction], fd, false) === fd)
              // Time for the kernel's Worker to let go of the end, if it is going to.
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
              seen.push((own as PipeEndpoint).live)
              seen.push(
                direction === "read"
                  ? far.tryWrite([new TextEncoder().encode("old")])
                  : far.tryRead([new Uint8Array(CAPACITY)]),
              )
            }
            const view = new DataView(lanes.a.memory.buffer)
            view.setUint32(IOVEC, BUFFER, true)
            view.setUint32(IOVEC + 4, 3, true)
            attempts = 0
            lanes.aRequests.length = 0
            const result = lanes.a.call(`fd_${direction}`, fd, IOVEC, 1, COUNT_OUT)
            expect(seen).toEqual([true, true, direction === "read" ? 3 : CAPACITY])
            expect(result).toBe(SUCCESS)
            expect(view.getUint32(COUNT_OUT, true)).toBe(3)
            if (direction === "write") expect(far.tryRead([new Uint8Array(CAPACITY)])).toBe(3)
            // Once the call returned, the kernel lets go of the old pipe.
            await eventually(() => own.live, false)
          } finally {
            sibling?.dispose()
          }
        },
        { fifos: true },
      ),
    TEST_CAP_MS,
  )
}

/** How a held read ends other than by reading bytes. */
const endings = [
  { name: "a signal", end: "interrupt", result: EINTR },
  { name: "the end of the file", end: "eof", result: SUCCESS },
  { name: "a trap", end: "trap", result: undefined },
] as const
for (const { name, end, result } of endings) {
  test(
    `the kernel lets go of a closed pipe once ${name} ended the blocked read`,
    () =>
      withRelayLanes(
        async (lanes) => {
          const controller = lanes.servedPipe()
          const far = controller.retain(PIPE_PID + 1, "write")
          let armed = false
          let held: boolean | undefined
          let sibling: KernelLane | undefined
          const finish = () => {
            if (!armed || lanes.aRequests.length === 0 || held !== undefined) return
            expect(sibling!.wasi.descriptors.close(read)).toBe(true)
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
            held = own.live
            if (end === "eof") far.close?.()
            if (end === "trap") throw new ExecutionUnwind("trapped")
          }
          const own = attachPipeEndpoint(controller.retain(PIPE_PID, "read").handle(), {
            checkActive: finish,
            interrupted: () => end === "interrupt" && held !== undefined,
          }) as PipeEndpoint
          const [read] = lanes.a.wasi.descriptors.addPipe(
            describeResource(own),
            describeResource(lanes.servedPipe().retain(PIPE_PID, "write")),
            { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
          )
          await warmPipe(lanes, read)
          sibling = createKernelLane(
            { client: lanes.sharedFs.connectSibling(lanes.identity), dispose() {} },
            relayLanePreview1(),
            { sibling: true },
          )
          try {
            const view = new DataView(lanes.a.memory.buffer)
            view.setUint32(IOVEC, BUFFER, true)
            view.setUint32(IOVEC + 4, 3, true)
            lanes.aRequests.length = 0
            armed = true
            const call = () => lanes.a.call("fd_read", read, IOVEC, 1, COUNT_OUT)
            if (result === undefined) expect(call).toThrow("trapped")
            else expect(call()).toBe(result)
            expect(held).toBe(true)
            await eventually(() => own.live, false)
          } finally {
            sibling.dispose()
          }
        },
        { fifos: true },
      ),
    TEST_CAP_MS,
  )
}

test(
  "an fd_read on a pipe end that another thread replaced before it started reads the replacement",
  () =>
    withRelayLanes(
      async (lanes) => {
        const old = lanes.pipe()
        await warmPipe(lanes, old.read)
        const replacement = lanes.pipe()
        await warmPipe(lanes, replacement.read)
        const { descriptors } = lanes.a.wasi
        const other = descriptors.get(replacement.write)!.resource as PipeEndpoint
        expect(other.tryWrite([new TextEncoder().encode("new")])).toBe(3)
        const end = descriptors.get(old.read)!.resource as PipeEndpoint
        const sibling = createKernelLane(
          { client: lanes.sharedFs.connectSibling(lanes.identity), dispose() {} },
          relayLanePreview1(),
          { sibling: true },
        )
        try {
          const tryRead = end.tryRead.bind(end)
          end.tryRead = (chunks) => {
            end.tryRead = tryRead
            expect(sibling.wasi.descriptors.dupTo(replacement.read, old.read, false)).toBe(old.read)
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
            return tryRead(chunks)
          }
          const view = new DataView(lanes.a.memory.buffer)
          view.setUint32(IOVEC, BUFFER, true)
          view.setUint32(IOVEC + 4, 8, true)
          expect(lanes.a.call("fd_read", old.read, IOVEC, 1, COUNT_OUT)).toBe(SUCCESS)
          expect(view.getUint32(COUNT_OUT, true)).toBe(3)
        } finally {
          sibling.dispose()
        }
      },
      { fifos: true },
    ),
  TEST_CAP_MS,
)

test(
  "a blocked fd_read of a program without threads asks the kernel for nothing",
  () =>
    withRelayLanes(
      async (lanes) => {
        const controller = lanes.servedPipe()
        const far = controller.retain(PIPE_PID + 1, "write")
        let attempts = 0
        const near = attachPipeEndpoint(controller.retain(PIPE_PID, "read").handle(), {
          checkActive: () => {
            attempts++
            if (attempts === 2) far.tryWrite([new TextEncoder().encode("abc")])
          },
        })
        const [read] = lanes.a.wasi.descriptors.addPipe(
          describeResource(near),
          describeResource(far),
          { readBase: PIPE_READ_RIGHTS, writeBase: PIPE_WRITE_RIGHTS },
        )
        await warmPipe(lanes, read)
        const view = new DataView(lanes.a.memory.buffer)
        view.setUint32(IOVEC, BUFFER, true)
        view.setUint32(IOVEC + 4, 3, true)
        attempts = 0
        lanes.aRequests.length = 0
        expect(lanes.a.call("fd_read", read, IOVEC, 1, COUNT_OUT)).toBe(SUCCESS)
        expect(attempts).toBe(2)
        expect(lanes.aRequests).toEqual([])
      },
      { fifos: true, threaded: false },
    ),
  TEST_CAP_MS,
)
