import { expect, test } from "bun:test"
import { EIO, ENOTCAPABLE, SUCCESS } from "../core/control/errno.js"
import { describeResource } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { attachPipeEndpoint, PipeEndpoint } from "../proc/pipes.js"
import { Errno } from "../vfs/errno.js"
import { FcntlFdCmd } from "../vfs/transport/lane-layout.js"
import {
  fdstatLane,
  PIPE_READ_RIGHTS,
  RelayLaneOp,
  type FdstatResult,
} from "./fixtures/relay-lane-ops.js"
import { eventually, PIPE_PID, TEST_CAP_MS, withRelayLanes } from "./fixtures/relay-lanes.js"

const readBase = PIPE_READ_RIGHTS | RIGHT_FD_FDSTAT_SET_FLAGS
const set = { fdflags: FDFLAG_NONBLOCK }

test(
  "a late pipe flag post cannot authorize a setter after the holder narrowed its slot",
  () =>
    withRelayLanes(async ({ a, b, pipe, cellRequests, holdNotices, cells }) => {
      const held = holdNotices()
      const { read, write, controller } = pipe({ readBase })
      try {
        const answer = b.run(RelayLaneOp.SET_FLAGS, read, set)
        await eventually(() => cellRequests.length, 1)
        expect(a.call("fd_fdstat_set_rights", read, PIPE_READ_RIGHTS, 0n)).toBe(SUCCESS)
        held.deliver()
        expect(await answer).toBe(ENOTCAPABLE)
        expect(fdstatLane(a, read)).toMatchObject({ errno: SUCCESS, fdflags: 0 })
        expect(await b.run(RelayLaneOp.FDSTAT, read)).toMatchObject({ errno: SUCCESS, fdflags: 0 })
        expect(a.call("fd_close", write)).toBe(SUCCESS)
        expect(a.call("fd_close", read)).toBe(SUCCESS)
        await eventually(() => cells.size, 0)
      } finally {
        controller.dispose()
      }
    }),
  TEST_CAP_MS,
)

test(
  "a pending fdstat keeps its pipe status until the call returns after last close",
  () =>
    withRelayLanes(async ({ a, b, pipe, cellRequests, holdNotices, cells }) => {
      const held = holdNotices()
      const { read, write, controller } = pipe({ readBase })
      try {
        const answer = b.run<FdstatResult>(RelayLaneOp.FDSTAT, read)
        await eventually(() => cellRequests.length, 1)
        expect(a.call("fd_close", read)).toBe(SUCCESS)
        expect(a.call("fd_close", write)).toBe(SUCCESS)
        await eventually(() => cells.releasedEarly, 1)
        held.deliver()
        expect(await answer).toMatchObject({ errno: SUCCESS, fdflags: 0 })
        await eventually(() => cells.size, 0)
        expect(cells.releasedEarly).toBe(0)
      } finally {
        controller.dispose()
      }
    }),
  TEST_CAP_MS,
)

test(
  "a lost status post fails both relay calls without changing the holder's word",
  () =>
    withRelayLanes(async ({ a, b, pipe, holdNotices, cellRequests }) => {
      const held = holdNotices()
      const { read, controller } = pipe({ readBase })
      try {
        const answer = b.run<FdstatResult>(RelayLaneOp.FDSTAT, read)
        await eventually(() => cellRequests.length, 1)
        held.lose()
        expect((await answer).errno).toBe(EIO)
        expect(await b.run(RelayLaneOp.SET_FLAGS, read, set)).toBe(EIO)
        expect(fdstatLane(a, read)).toMatchObject({ errno: SUCCESS, fdflags: 0 })
      } finally {
        controller.dispose()
      }
    }),
  TEST_CAP_MS,
)

test(
  "a transferred end shares the original word and outlives the first publication",
  () =>
    withRelayLanes(async ({ a, b, pipe, postedCells, releasedCells, cells }) => {
      const { controller, read, write } = pipe({ readBase })
      try {
        const source = a.wasi.descriptors.get(read)!.resource
        if (!(source instanceof PipeEndpoint)) throw new Error("missing pipe end")
        const copy = controller.duplicate(source)
        const transferred = attachPipeEndpoint(structuredClone(copy.handle()))
        const other = a.wasi.descriptors.open(transferred, readBase, 0n)
        expect(new Set(postedCells).size).toBe(3)
        expect(await b.run(RelayLaneOp.SET_FLAGS, other, set)).toBe(SUCCESS)
        expect(source.fdflags).toBe(FDFLAG_NONBLOCK)
        expect(a.call("fd_close", read)).toBe(SUCCESS)
        await eventually(() => releasedCells.length, 1)
        expect(releasedCells).toEqual([postedCells[0]!])
        expect(await b.run(RelayLaneOp.FDSTAT, other)).toMatchObject({ errno: SUCCESS, ...set })
        expect(a.call("fd_close", other)).toBe(SUCCESS)
        expect(a.call("fd_close", write)).toBe(SUCCESS)
        await eventually(() => cells.size, 0)
      } finally {
        controller.dispose()
      }
    }),
  TEST_CAP_MS,
)

test(
  "pipe status calls reject a stale incarnation before asking for a cell",
  () =>
    withRelayLanes(async ({ a, pipe, cellRequests }) => {
      const { read, controller } = pipe({ readBase })
      try {
        const stale = a.fs.client.readSlot(read)!.slotIncarnation + 1
        for (const cmd of [FcntlFdCmd.F_GETFL, FcntlFdCmd.F_SETFL]) {
          expect(() => a.fs.client.fcntlFdSync(read, cmd, 0n, stale)).toThrow(
            expect.objectContaining({ errno: Errno.ESTALE }),
          )
        }
        expect(cellRequests).toEqual([])
      } finally {
        controller.dispose()
      }
    }),
  TEST_CAP_MS,
)

test(
  "a failed second publication withdraws the first before either slot is installed",
  () =>
    withRelayLanes(async ({ a, servedPipe, aRequests }) => {
      const controller = servedPipe()
      const read = controller.retain(PIPE_PID, PipeDirection.READ)
      const write = controller.retain(PIPE_PID, PipeDirection.WRITE)
      const withdrawn: string[] = []
      let posts = 0
      a.fs.publishCells({
        post() {
          if (++posts === 2) throw new Error("second post failed")
          return "first"
        },
        withdraw(id) {
          withdrawn.push(id)
        },
      })
      try {
        aRequests.length = 0
        expect(() =>
          a.wasi.descriptors.addPipe(describeResource(read), describeResource(write), {
            readBase,
            writeBase: 0n,
          }),
        ).toThrow("second post failed")
        expect(withdrawn).toEqual(["first"])
        expect(aRequests).toEqual([])
      } finally {
        read.close()
        write.close()
        controller.dispose()
      }
    }),
  TEST_CAP_MS,
)
