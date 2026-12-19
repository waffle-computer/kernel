import { expect, test } from "bun:test"
import { EBADF, EIO, ENOTSUP, SUCCESS } from "../core/control/errno.js"
import { PipeDirection } from "../core/slot-kind.js"
import { RelayLaneOp } from "./fixtures/relay-lane-ops.js"
import {
  blockedWindow,
  eventually,
  PIPE_PID,
  readText,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type WriteResult,
} from "./fixtures/relay-lanes.js"

// A pipe A creates in its Worker reaches the page as a notice on A's image's attachment port, while
// A hands the kernel the ring of each end it installs on its kernel lane. The kernel's map of the
// pipe can therefore arrive before the notice does.

test(
  "B's first transfer on a pipe whose notice is still in flight waits for it, then succeeds",
  async () => {
    await withRelayLanes(async ({ a, b, pipe, holdNotices, mapped, pipeInstallers, identity }) => {
      const { deliver } = holdNotices()
      const { read, write, controller } = pipe()
      let answered = false
      const reply = b.run<WriteResult>(RelayLaneOp.WRITE, write, { text: "first" }).finally(() => {
        answered = true
      })
      await eventually(() => mapped.includes(controller.sharedHandle().id), true)
      await blockedWindow()
      expect(answered).toBe(false)
      deliver()
      expect(await reply).toEqual({ errno: 0, written: 5 })
      expect(readText(a, read, 16)).toEqual({ errno: 0, text: "first" })
      // The request names the context that installed the end: A's process.
      expect(pipeInstallers).toEqual([identity.contextKey])
    })
  },
  TEST_CAP_MS,
)

test(
  "B's last close of an end whose pipe's notice is in flight returns once the end is released",
  async () => {
    await withRelayLanes(async (lanes) => {
      const { sharedFs, a, b, pipe, holdNotices, releasedEnds, mapped, faults } = lanes
      const { deliver } = holdNotices()
      const { read, write, controller } = pipe()
      let answered = false
      // B never held the write end's ring, so the kernel has the page release A's reference.
      const reply = b.run<{ errno: number }>(RelayLaneOp.CLOSE, write).finally(() => {
        answered = true
      })
      await eventually(() => releasedEnds.includes(controller.sharedHandle().id), true)
      await blockedWindow()
      expect(answered).toBe(false)
      expect(tryReadA(a, read)).not.toBe(0)
      deliver()
      expect((await reply).errno).toBe(0)
      expect(tryReadA(a, read)).toBe(0)
      expect(sharedFs.kernelPipeCount).toBe(0)
      expect(mapped).toEqual([])
      expect(faults).toEqual([])
    })
  },
  TEST_CAP_MS,
)

test(
  "a pipe whose notice can no longer arrive is answered at once, and a waiting map ends with it",
  async () => {
    await withRelayLanes(async ({ a, b, pipe, holdNotices, mapped, faults }) => {
      // A's image stopped with the notices undelivered, and its join released without them.
      const lost = holdNotices()
      const unknown = pipe()
      lost.lose()
      expect(await b.run<WriteResult>(RelayLaneOp.WRITE, unknown.write, { text: "x" })).toEqual({
        errno: ENOTSUP,
        written: 0,
      })
      expect(mapped).toEqual([unknown.controller.sharedHandle().id])

      // A map already waiting when the notice is lost ends with it.
      const losing = holdNotices()
      const waiting = pipe()
      let answered = false
      const reply = b
        .run<WriteResult>(RelayLaneOp.WRITE, waiting.write, { text: "y" })
        .finally(() => {
          answered = true
        })
      await eventually(() => mapped.includes(waiting.controller.sharedHandle().id), true)
      await blockedWindow()
      expect(answered).toBe(false)
      losing.lose()
      expect((await reply).errno).toBe(ENOTSUP)
      expect(writeText(a, waiting.write, "local")).toBe(0)
      expect(faults).toEqual([])
    })
  },
  TEST_CAP_MS,
)

test(
  "a pipe the kernel lets go of while its map waits for the notice is not left mapped",
  async () => {
    await withRelayLanes(async ({ sharedFs, b, pipe, holdNotices, mapped, unmapped, identity }) => {
      const { deliver } = holdNotices()
      const { write, controller } = pipe()
      const id = controller.sharedHandle().id
      const reply = b.run<WriteResult>(RelayLaneOp.WRITE, write, { text: "gone" })
      await eventually(() => mapped.includes(id), true)
      // The process exits with the map still waiting: the kernel lets the pipe go at once.
      const exited = sharedFs.reapProcess(identity)
      await blockedWindow()
      deliver()
      await reply
      await exited
      await eventually(() => unmapped.includes(id), true)
      expect(sharedFs.kernelPipeCount).toBe(0)
    })
  },
  TEST_CAP_MS,
)

test(
  "a release that waits past the kernel's stop still happens",
  async () => {
    await withRelayLanes(async ({ sharedFs, b, pipe, holdNotices, releasedEnds, laneOfA }) => {
      const { lane: c } = await laneOfA()
      const { deliver } = holdNotices()
      const { write, controller } = pipe()
      const reader = controller.retain(PIPE_PID, PipeDirection.READ)
      // The kernel's stop does not wait for the page, and ends the close that does.
      const reply = b.run<{ errno: number }>(RelayLaneOp.CLOSE, write)
      await eventually(() => releasedEnds.includes(controller.sharedHandle().id), true)
      // The descriptor is gone while the close still waits, whatever that close will answer.
      expect(await c.run<{ errno: number }>(RelayLaneOp.CLOSE, write)).toEqual({ errno: EBADF })
      await sharedFs.dispose()
      // The stop retires the lane right after that close's reply. A thread that wakes later finds
      // the lane gone instead of the reply.
      expect([SUCCESS, EIO]).toContain((await reply).errno)
      expect(reader.tryRead([new Uint8Array(1)])).not.toBe(0)
      deliver()
      await eventually(() => reader.tryRead([new Uint8Array(1)]), 0)
      expect(sharedFs.kernelPipeCount).toBe(0)
    })
  },
  TEST_CAP_MS,
)
