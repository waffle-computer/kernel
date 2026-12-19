import { expect, test } from "bun:test"
import { EBADF, SUCCESS } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { RIGHT_POLL_FD_READWRITE } from "../core/rights.js"
import { TtyIoctl } from "../proc/tty/table.js"
import {
  ioctlLane,
  openLane,
  PIPE_READ_RIGHTS,
  PIPE_WRITE_RIGHTS,
  RelayLaneOp,
  type IoctlResult,
} from "./fixtures/relay-lane-ops.js"
import {
  readText,
  TEST_CAP_MS,
  withRelayLanes,
  writeText,
  type RelayLanes,
} from "./fixtures/relay-lanes.js"

// `FIONREAD` on both ends of a pipe, asked by the lane that made the pipe and by one that has to
// ask the kernel. tests/fixtures/pipe-unread-bytes.c compares the same counts with Linux.
const request = TtyIoctl.FIONREAD

function count({ result, output }: IoctlResult): number {
  if (result !== 0) return result
  return new DataView(output.buffer, output.byteOffset).getUint32(0, true)
}

async function counts({ a, b }: RelayLanes, fd: number) {
  return {
    holder: count(ioctlLane(a, a.wasi.descriptors, fd, request)),
    sibling: count(await b.run<IoctlResult>(RelayLaneOp.IOCTL, fd, { request })),
  }
}

const both = (bytes: number) => ({ holder: bytes, sibling: bytes })

async function expectUnread(lanes: RelayLanes, read: number, write: number) {
  const { a } = lanes
  const expectBytes = async (bytes: number) => {
    expect(await counts(lanes, read)).toEqual(both(bytes))
    expect(await counts(lanes, write)).toEqual(both(bytes))
  }
  await expectBytes(0)
  expect(writeText(a, write, "hello")).toBe(SUCCESS)
  await expectBytes(5)
  expect(readText(a, read, 2)).toEqual({ errno: SUCCESS, text: "he" })
  await expectBytes(3)
  expect(writeText(a, write, "abcd")).toBe(SUCCESS)
  await expectBytes(7)
  expect(a.call("fd_close", read)).toBe(SUCCESS)
  expect(await counts(lanes, write)).toEqual(both(7))
  expect(await counts(lanes, read)).toEqual(both(-EBADF))
}

test(
  "both ends of a pipe give its unread bytes",
  () =>
    withRelayLanes(async (lanes) => {
      const { read, write } = lanes.pipe()
      await expectUnread(lanes, read, write)
    }),
  TEST_CAP_MS,
)

test(
  "both ends of a FIFO give its unread bytes",
  () =>
    withRelayLanes(
      async (lanes) => {
        expect(lanes.mkfifo("p")).toBe(SUCCESS)
        // Lane B opens first, so the page makes the pipe without waiting on lane A's thread.
        const open = { text: "p", rights: PIPE_READ_RIGHTS, fdflags: FDFLAG_NONBLOCK }
        const read = await lanes.b.run<{ errno: number; fd: number }>(RelayLaneOp.OPEN, 0, open)
        expect(read.errno).toBe(SUCCESS)
        const write = openLane(lanes.a, "p", { rights: PIPE_WRITE_RIGHTS })
        expect(write.errno).toBe(SUCCESS)
        await expectUnread(lanes, read.fd, write.fd)
      },
      { fifos: true },
    ),
  TEST_CAP_MS,
)

test(
  "the count does not change what a poll of the write end reports",
  () =>
    withRelayLanes(async (lanes) => {
      const { write } = lanes.pipe({ writeBase: PIPE_WRITE_RIGHTS | RIGHT_POLL_FD_READWRITE })
      const { b } = lanes
      expect(writeText(lanes.a, write, "hello")).toBe(SUCCESS)
      const before = await b.run<{ nbytes: number }>(RelayLaneOp.GRANTED_POLL, write)
      expect(before.nbytes).toBe(0)
      expect(await counts(lanes, write)).toEqual(both(5))
      expect(await b.run(RelayLaneOp.GRANTED_POLL, write)).toEqual(before)
    }),
  TEST_CAP_MS,
)
