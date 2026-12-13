import { expect, test } from "bun:test"
import { EAGAIN, ENOTCAPABLE, ENOTSUP, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import {
  fdstatLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RelayControl,
  RelayLaneOp,
  type FdstatResult,
} from "./fixtures/relay-lane-ops.js"
import {
  eventually,
  PIPE_PID,
  readText,
  TEST_CAP_MS,
  tryReadA,
  withRelayLanes,
  writeText,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

const rights = {
  readBase: PIPE_READ_RIGHTS | RIGHT_FD_FDSTAT_SET_FLAGS,
  writeBase: PIPE_WRITE_RIGHTS | RIGHT_FD_FDSTAT_SET_FLAGS,
}
type Pipe = ReturnType<RelayLanes["pipe"]>

function pipeTest(label: string, run: (lanes: RelayLanes, pipe: Pipe) => Promise<void>) {
  async function exercise(lanes: RelayLanes) {
    const pipe = lanes.pipe(rights)
    try {
      await run(lanes, pipe)
      expect(lanes.a.call("fd_close", pipe.write)).toBe(SUCCESS)
      expect(lanes.a.call("fd_close", pipe.read)).toBe(SUCCESS)
      await eventually(() => lanes.sharedFs.kernelPipeCount, 0)
      expect(lanes.unmapped).toEqual(lanes.mapped)
      expect(lanes.faults).toEqual([])
      expect(lanes.createdFifos).toEqual([])
    } finally {
      pipe.controller.dispose()
    }
  }
  test(label, () => withRelayLanes(exercise), TEST_CAP_MS)
}

async function expectFlags({ a, b }: RelayLanes, fd: number, fdflags: number) {
  const expected = { errno: SUCCESS, fdflags }
  expect(fdstatLane(a, fd)).toMatchObject(expected)
  expect(await b.run<FdstatResult>(RelayLaneOp.FDSTAT, fd)).toMatchObject(expected)
}

pipeTest(
  "the first relay lookup sees the holder's flags only on that description",
  async (lanes, { read, write, controller }) => {
    const { a } = lanes
    const alias = a.wasi.descriptors.dup(read)
    const other = a.wasi.descriptors.open(
      controller.retain(PIPE_PID, PipeDirection.READ),
      rights.readBase,
      0n,
    )
    expect(a.call("fd_fdstat_set_flags", alias, FDFLAG_NONBLOCK)).toBe(SUCCESS)
    await expectFlags(lanes, read, FDFLAG_NONBLOCK)
    await expectFlags(lanes, alias, FDFLAG_NONBLOCK)
    await expectFlags(lanes, write, 0)
    await expectFlags(lanes, other, 0)
    expect(a.call("fd_fdstat_set_flags", read, 0)).toBe(SUCCESS)
    await expectFlags(lanes, alias, 0)
    expect(a.call("fd_close", other)).toBe(SUCCESS)
    expect(a.call("fd_close", alias)).toBe(SUCCESS)
  },
)

pipeTest(
  "a relay can set flags on first use and a dup keeps its own set-flags right",
  async (lanes, { read, write }) => {
    const { a, b } = lanes
    const set = (fd: number, fdflags: number) => b.run(RelayLaneOp.SET_FLAGS, fd, { fdflags })
    expect(await set(read, FDFLAG_NONBLOCK)).toBe(SUCCESS)
    await expectFlags(lanes, read, FDFLAG_NONBLOCK)
    await expectFlags(lanes, write, 0)
    expect(readText(a, read, 1)).toEqual({ errno: EAGAIN, text: "" })
    const { fd: alias } = await b.run<{ fd: number }>(RelayLaneOp.DUP, read)
    expect(a.call("fd_fdstat_set_rights", read, PIPE_READ_RIGHTS, 0n)).toBe(SUCCESS)
    expect(await set(read, 0)).toBe(ENOTCAPABLE)
    expect(a.call("fd_fdstat_set_flags", read, 0)).toBe(ENOTCAPABLE)
    expect(await set(alias, FDFLAG_APPEND)).toBe(ENOTSUP)
    await expectFlags(lanes, read, FDFLAG_NONBLOCK)
    expect(await set(alias, 0)).toBe(SUCCESS)
    await expectFlags(lanes, read, 0)
    expect(await set(alias, FDFLAG_NONBLOCK)).toBe(SUCCESS)
    expect(await b.run(RelayLaneOp.CLOSE, alias)).toEqual({ errno: SUCCESS })
    await expectFlags(lanes, read, FDFLAG_NONBLOCK)
  },
)

// B has one request in flight. Its first service is either the answer or a failed
// transfer just before waiting. Only then may A supply data or make room.
async function transfer(
  { control, b }: RelayLanes,
  op: typeof RelayLaneOp.READ | typeof RelayLaneOp.WRITE,
  fd: number,
  release: () => void,
) {
  const served = () => Atomics.load(control, RelayControl.SERVED)
  const before = served()
  const { reply } = await b.post(op, fd, { count: 1, text: "x" })
  await eventually(() => served() !== before, true)
  release()
  return { result: await reply, waited: served() - before > 1 }
}

pipeTest(
  "an adopted empty reader returns EAGAIN until the holder restores blocking",
  async (lanes, { read, write }) => {
    const { a } = lanes
    await expectFlags(lanes, read, 0)
    const receive = () =>
      transfer(lanes, RelayLaneOp.READ, read, () => {
        expect(writeText(a, write, "x")).toBe(SUCCESS)
      })
    expect(a.call("fd_fdstat_set_flags", read, FDFLAG_NONBLOCK)).toBe(SUCCESS)
    const empty = await receive()
    const remaining = tryReadA(a, read)
    expect(a.call("fd_fdstat_set_flags", read, 0)).toBe(SUCCESS)
    expect(await receive()).toEqual({ result: { errno: SUCCESS, text: "x" }, waited: true })
    expect(tryReadA(a, read)).toBe(-EAGAIN)
    expect(empty).toEqual({ result: { errno: EAGAIN, text: "" }, waited: false })
    expect(remaining).toBe("x")
  },
)

pipeTest(
  "an adopted full writer returns EAGAIN until the holder restores blocking",
  async (lanes, { read, write, controller }) => {
    const { a } = lanes
    await expectFlags(lanes, write, 0)
    const fill = "y".repeat(controller.sharedHandle().capacity)
    const send = () =>
      transfer(lanes, RelayLaneOp.WRITE, write, () => {
        expect(readText(a, read, fill.length)).toEqual({ errno: SUCCESS, text: fill })
      })
    expect(a.call("fd_fdstat_set_flags", write, FDFLAG_NONBLOCK)).toBe(SUCCESS)
    expect(writeText(a, write, fill)).toBe(SUCCESS)
    expect(writeText(a, write, "x")).toBe(EAGAIN)
    const full = await send()
    const remaining = tryReadA(a, read)
    expect(a.call("fd_fdstat_set_flags", write, 0)).toBe(SUCCESS)
    expect(writeText(a, write, fill)).toBe(SUCCESS)
    expect(await send()).toEqual({ result: { errno: SUCCESS, written: 1 }, waited: true })
    expect(tryReadA(a, read)).toBe("x")
    expect(full).toEqual({ result: { errno: EAGAIN, written: 0 }, waited: false })
    expect(remaining).toBe(-EAGAIN)
  },
)
