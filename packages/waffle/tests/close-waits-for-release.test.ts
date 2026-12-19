import { expect, test } from "bun:test"
import { EAGAIN, EPIPE } from "../core/control/errno.js"
import { descriptorKernelFd } from "../core/descriptors.js"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController } from "../proc/pipes.js"
import { WorkerPipeBroker } from "../proc/worker-pipes.js"
import {
  LANE_CONTROL_WORDS,
  LANE_PAYLOAD_BYTES,
  LaneState,
  VfsOpcode,
  WORD_STATE,
} from "../vfs/transport/lane-layout.js"
import { closeSlots } from "../vfs/transport/slot-description.js"
import { spawnKeeping } from "./fixtures/endpoint-export-harness.js"
import { RelayLaneOp, type PipeFds } from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  B_ROOT,
  eventually,
  PIPE_PID,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  type RelayLanes,
  type RelayPipe,
  type RemoteLane,
} from "./fixtures/relay-lanes.js"
import { siblingLane } from "./fixtures/sibling-lane.js"

// A close returns once the kernel released the end it closed, as Linux's closer waits. Lane B closes
// a pipe end lane A installed, so the kernel has the page release it. The page holds the pipe's
// notice back, so that release, and with it B's close, stays unfinished for as long as a test needs.

const END_OF_FILE = 0

interface WaitingClose {
  readonly pipe: RelayPipe
  /** Settles when B's close returns. */
  readonly closed: Promise<{ readonly errno: number }>
  returned(): boolean
  /** The pipe's notice reaches the page, so the release can finish. */
  deliver(): void
  /** The pipe's notice is lost, so the page has no reference to release. */
  lose(): void
}

/** Lane B's close of A's write end, waiting for the kernel's release. */
async function waitingClose(lanes: RelayLanes, lane: RemoteLane = lanes.b): Promise<WaitingClose> {
  const { deliver, lose } = lanes.holdNotices()
  const pipe = lanes.pipe()
  let returned = false
  const closed = lane.run<{ errno: number }>(RelayLaneOp.CLOSE, pipe.write).finally(() => {
    returned = true
  })
  await eventually(() => lanes.releasedEnds.includes(pipe.controller.sharedHandle().id), true)
  await blockedWindow()
  expect(returned).toBe(false)
  return { pipe, closed, returned: () => returned, deliver, lose }
}

test(
  "a dup2 returns once the end it replaced is released",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, b } = lanes
      const { deliver } = lanes.holdNotices()
      const source = lanes.pipe()
      const replaced = lanes.pipe()
      let returned = false
      const dup = b
        .run<number>(RelayLaneOp.DUP_TO, source.read, { target: replaced.write })
        .finally(() => {
          returned = true
        })
      await eventually(
        () => lanes.releasedEnds.includes(replaced.controller.sharedHandle().id),
        true,
      )
      await blockedWindow()
      expect(returned).toBe(false)
      deliver()
      expect(await dup).toBe(replaced.write)
      expect(tryReadA(a, replaced.read)).toBe(END_OF_FILE)
    })
  },
  TEST_CAP_MS,
)

test(
  "a bulk close answers once every end it closed is released",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs, identity } = lanes
      const c = siblingLane(sharedFs, identity)
      try {
        const { deliver } = lanes.holdNotices()
        const pipes = [lanes.pipe(), lanes.pipe()]
        const slots = pipes.map(({ write }) => ({
          fd: descriptorKernelFd(a.wasi.descriptors.get(write)!)!,
          incarnation: 0,
        }))
        c.publishOnly(VfsOpcode.CLOSE_MANY, () =>
          closeSlots(c.lane.fs.client, slots, LANE_PAYLOAD_BYTES),
        )
        const state = new Int32Array(c.connection.sab, 0, LANE_CONTROL_WORDS)
        for (const { controller } of pipes) {
          await eventually(() => lanes.releasedEnds.includes(controller.sharedHandle().id), true)
        }
        await blockedWindow()
        expect(Atomics.load(state, WORD_STATE)).not.toBe(LaneState.DONE)
        deliver()
        await eventually(() => Atomics.load(state, WORD_STATE), LaneState.DONE)
        for (const { read } of pipes) expect(tryReadA(a, read)).toBe(END_OF_FILE)
        await sharedFs.detachLane(c.connection)
      } finally {
        c.lane.dispose()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "a close whose notice is lost has no page reference to release",
  async () => {
    await withRelayLanes(async (lanes) => {
      const close = await waitingClose(lanes)
      close.lose()
      expect(await close.closed).toEqual({ errno: 0 })
      expect(lanes.faults).toEqual([])
    })
  },
  TEST_CAP_MS,
)

test(
  "a close succeeds and reports one fault when the page refuses another root's release",
  async () => {
    const broker = new WorkerPipeBroker({ relay: "manual" })
    const controller = new PipeController({ capacity: 64, relay: "manual" })
    try {
      await withRelayLanes(
        async (lanes) => {
          const close = await waitingClose(lanes)
          close.deliver()
          expect(await close.closed).toEqual({ errno: 0 })
          await eventually(() => lanes.faults.length, 1)
          expect(lanes.faults[0]?.message).toContain("leaked: The pipe belongs to another root")
        },
        { pipeRoot: B_ROOT, program: { broker, open: () => controller } },
      )
    } finally {
      broker.dispose()
      controller.dispose()
    }
  },
  TEST_CAP_MS,
)

test(
  "a signal does not end a waiting close",
  async () => {
    await withRelayLanes(async (lanes) => {
      const close = await waitingClose(lanes)
      lanes.signalB()
      await blockedWindow()
      expect(close.returned()).toBe(false)
      close.deliver()
      expect(await close.closed).toEqual({ errno: 0 })
      expect(tryReadA(lanes.a, close.pipe.read)).toBe(END_OF_FILE)
    })
  },
  TEST_CAP_MS,
)

test(
  "another lane's close does not wait for a release it did not start",
  async () => {
    await withRelayLanes(async (lanes) => {
      const unrelated = lanes.pipe()
      const { lane: c } = await lanes.laneOfA()
      const close = await waitingClose(lanes)
      expect(await c.run<{ errno: number }>(RelayLaneOp.CLOSE, unrelated.write)).toEqual({
        errno: 0,
      })
      expect(tryReadA(lanes.a, unrelated.read)).toBe(END_OF_FILE)
      expect(close.returned()).toBe(false)
      close.deliver()
      expect(await close.closed).toEqual({ errno: 0 })
    })
  },
  TEST_CAP_MS,
)

test(
  "the process's exit does not wait for a waiting close, and the pipe is let go",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, identity } = lanes
      const close = await waitingClose(lanes)
      const reader = close.pipe.controller.retain(PIPE_PID, PipeDirection.READ)
      const writer = close.pipe.controller.retain(PIPE_PID, PipeDirection.WRITE)
      await sharedFs.reapProcess(identity)
      await close.closed
      close.deliver()
      writer.close()
      await eventually(() => reader.tryRead([new Uint8Array(1)]), END_OF_FILE)
      expect(sharedFs.kernelPipeCount).toBe(0)
    })
  },
  TEST_CAP_MS,
)

test(
  "a spawn stages while a sibling's close waits",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs, identity } = lanes
      const kept = lanes.pipe()
      const slot = descriptorKernelFd(a.wasi.descriptors.get(kept.write)!)!
      const close = await waitingClose(lanes)
      const child = await spawnKeeping(sharedFs, identity, slot)
      expect(close.returned()).toBe(false)
      close.deliver()
      expect(await close.closed).toEqual({ errno: 0 })
      await sharedFs.reapProcess(child.identity)
      await child.release()
    })
  },
  TEST_CAP_MS,
)

test(
  "a lane that goes away during a bulk close leaves the ends it would have released to the kernel",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { a, sharedFs, identity, releasedEnds, holdNotices, pipe } = lanes
      const c = siblingLane(sharedFs, identity)
      try {
        // C installed the first pipe, so C's reply would hand it that end. A installed the second.
        const own = pipe({}, c.lane)
        const ownReader = own.controller.retain(PIPE_PID, PipeDirection.READ)
        const { deliver } = holdNotices()
        const foreign = pipe()
        const ownFd = descriptorKernelFd(c.lane.wasi.descriptors.get(own.write)!)!
        const foreignFd = descriptorKernelFd(a.wasi.descriptors.get(foreign.write)!)!
        const slots = [
          { fd: ownFd, incarnation: 0, held: true },
          { fd: foreignFd, incarnation: 0 },
        ]
        c.publishOnly(VfsOpcode.CLOSE_MANY, () =>
          closeSlots(c.lane.fs.client, slots, LANE_PAYLOAD_BYTES),
        )
        await eventually(() => releasedEnds.includes(foreign.controller.sharedHandle().id), true)
        const byte = [new Uint8Array(1)]
        expect(ownReader.tryRead(byte)).toBe(-EAGAIN)
        await sharedFs.detachLane(c.connection)
        await eventually(() => ownReader.tryRead(byte), END_OF_FILE)
        deliver()
        await eventually(() => tryReadA(a, foreign.read), END_OF_FILE)
        expect(lanes.faults).toEqual([])
      } finally {
        c.lane.dispose()
      }
    })
  },
  TEST_CAP_MS,
)

test(
  "dup2 over a number another thread reused releases the pipe end it replaces",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { b, servedPipe, pipe } = lanes
      const { lane: c } = await lanes.laneOfA()
      const old = servedPipe()
      const ends = await b.run<PipeFds>(RelayLaneOp.PIPE, 0, {
        pipe: {
          read: old.retain(PIPE_PID, PipeDirection.READ).handle(),
          write: old.retain(PIPE_PID, PipeDirection.WRITE).handle(),
        },
      })
      // C closes B's read end and A reuses its number, while B's table still names the old pipe.
      expect(await c.run(RelayLaneOp.CLOSE, ends.read)).toEqual({ errno: 0 })
      const reused = pipe()
      expect(reused.read).toBe(ends.read)
      const writer = reused.controller.retain(PIPE_PID, PipeDirection.WRITE)
      const byte = [new Uint8Array(1)]
      expect(writer.tryWrite(byte)).toBe(1)
      expect(await b.run<number>(RelayLaneOp.DUP_TO, ends.write, { target: reused.read })).toBe(
        reused.read,
      )
      expect(writer.tryWrite(byte)).toBe(-EPIPE)
      expect(lanes.faults).toEqual([])
    })
  },
  TEST_CAP_MS,
)
