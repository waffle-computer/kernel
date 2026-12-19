import { expect, test } from "bun:test"
import { EBADF, SUCCESS } from "../core/control/errno.js"
import { RIGHT_FD_FILESTAT_GET, RIGHT_FD_READ } from "../core/rights.js"
import { PipeDirection } from "../core/slot-kind.js"
import { installRelayedTerminals } from "../proc/tty/relayed.js"
import { TtyIoctl } from "../proc/tty/table.js"
import { ProcessErrno } from "../proc/types.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import type { KernelLane } from "./fixtures/kernel-lane.js"
import {
  adoptPipes,
  mappedPipe,
  ownEnd,
  siblingLane,
  waitUntilGone,
} from "./fixtures/pipe-replacement.js"
import { ioctlLane, openLane } from "./fixtures/relay-lane-ops.js"
import { TEST_CAP_MS, writeText } from "./fixtures/relay-lanes.js"
import { withTtyLanes, type TtyLanes } from "./fixtures/tty-lanes.js"

// Thread B asks `FIONREAD` of a pipe end. Thread A replaces or closes the descriptor after B looked
// it up and before the count. The number never stopped naming an open file when `dup2` replaced it,
// so B gets an answer for the old file or the new one, as on Linux.

/** Which thread made the pipe: B itself, or another one, whose pipe ends B counts in the kernel. */
const Maker = { SELF: "this image", OTHER: "another image" } as const
type Maker = (typeof Maker)[keyof typeof Maker]

const OLD = "old pipe"

/** `FIONREAD` on `fd`: the count, or a negative errno. */
function unread(lane: KernelLane, fd: number): number {
  const { result, output } = ioctlLane(lane, lane.wasi.descriptors, fd, TtyIoctl.FIONREAD)
  if (result !== 0) return result
  return new DataView(output.buffer, output.byteOffset).getUint32(0, true)
}

/** Run `step` in B's next count of `fd`, between the lookup and the count. */
function beforeCount(lane: KernelLane, fd: number, maker: Maker, step: () => void) {
  const steps = { ran: 0 }
  const once = () => {
    if (steps.ran++ === 0) step()
  }
  if (maker === Maker.SELF) {
    const end = ownEnd(lane, fd)
    const count = end.unreadBytes.bind(end)
    end.unreadBytes = () => {
      once()
      waitUntilGone(end)
      return count()
    }
    return steps
  }
  expect(lane.wasi.descriptors.get(fd)).toBeDefined()
  const { client } = lane.fs
  const invoke = client.invokeSync.bind(client)
  client.invokeSync = (opcode, ...rest) => {
    if (opcode === VfsOpcode.ENDPOINT_IO) once()
    return invoke(opcode, ...rest)
  }
  return steps
}

function openFile(lane: KernelLane, rights: bigint) {
  lane.fs.writeFile("/file", new Uint8Array(7))
  const { errno, fd } = openLane(lane, "file", { rights })
  expect(errno).toBe(SUCCESS)
  return { fd, expected: -ProcessErrno.NOTTY }
}

/** What thread A puts at the pipe end's number, and what `FIONREAD` then gives. */
const REPLACEMENTS: Record<
  string,
  (lanes: TtyLanes, direction: PipeDirection) => Promise<{ fd: number; expected: number }>
> = {
  "another pipe": async (lanes, direction) => {
    const pipe = await mappedPipe(lanes)
    expect(writeText(lanes.a, pipe.write, "new")).toBe(SUCCESS)
    return { fd: pipe[direction], expected: 3 }
  },
  "a terminal": async (lanes) => {
    const { master, slave } = lanes.openPty()
    expect(writeText(lanes.a, master, "line\n")).toBe(SUCCESS)
    return { fd: slave, expected: 5 }
  },
  "a readable file": async ({ a }) => openFile(a, RIGHT_FD_READ),
  "a file without the rights to count a pipe": async ({ a }) => openFile(a, RIGHT_FD_FILESTAT_GET),
}

/** Both threads' lanes: B, which counts a pipe end `maker` made, and A. */
async function withThreads(
  maker: Maker,
  run: (lanes: TtyLanes, b: KernelLane, a: KernelLane) => Promise<void>,
): Promise<void> {
  await withTtyLanes(async (lanes) => {
    const sibling = await siblingLane(lanes)
    try {
      await adoptPipes(lanes, lanes.a)
      for (const lane of [lanes.a, sibling])
        installRelayedTerminals(lane.wasi.descriptors, lanes.tty)
      const [b, a] = maker === Maker.SELF ? [lanes.a, sibling] : [sibling, lanes.a]
      await run(lanes, b, a)
    } finally {
      sibling.dispose()
    }
  })
}

for (const maker of Object.values(Maker)) {
  for (const direction of [PipeDirection.READ, PipeDirection.WRITE]) {
    for (const [name, create] of Object.entries(REPLACEMENTS)) {
      test(
        `FIONREAD on a ${direction} end of ${maker} follows ${name} put at its number`,
        () =>
          withThreads(maker, async (lanes, b, a) => {
            const old = await mappedPipe(lanes)
            expect(writeText(lanes.a, old.write, OLD)).toBe(SUCCESS)
            const fd = old[direction]
            const replacement = await create(lanes, direction)
            const steps = beforeCount(b, fd, maker, () =>
              expect(a.wasi.descriptors.dupTo(replacement.fd, fd, false)).toBe(fd),
            )
            expect(unread(b, fd)).toBe(replacement.expected)
            expect(steps.ran).toBeGreaterThan(0)
          }),
        TEST_CAP_MS,
      )
    }
  }

  test(
    `FIONREAD on an end of ${maker} that another thread closes is EBADF`,
    () =>
      withThreads(maker, async (lanes, b, a) => {
        const { read } = await mappedPipe(lanes)
        const steps = beforeCount(b, read, maker, () =>
          expect(a.call("fd_close", read)).toBe(SUCCESS),
        )
        expect(unread(b, read)).toBe(-EBADF)
        expect(steps.ran).toBe(1)
      }),
    TEST_CAP_MS,
  )
}
