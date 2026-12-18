import { expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import type { TtyEndpoint } from "../proc/tty/endpoint.js"
import {
  decodeTermios,
  encodeTermios,
  TermiosCC,
  TermiosLFlag,
  TERMIOS_BYTES,
  TtyIoctl,
} from "../proc/tty/table.js"
import { VfsOpcode } from "../vfs/transport/lane-layout.js"
import type { KernelLane } from "./fixtures/kernel-lane.js"
import { ioctlLane } from "./fixtures/relay-lane-ops.js"
import { readText, TEST_CAP_MS, writeText } from "./fixtures/relay-lanes.js"
import { withTtyLanes } from "./fixtures/tty-lanes.js"

// A program with threads asks the kernel to hold its terminal's descriptor only for a call that
// waits or goes in parts. A transfer that is ready costs no kernel request.

/** The terminal's room for output is less than twice this, the most it can grow to as output. */
const MAY_NOT_FIT = 40_000

/** Give the slave raw mode with these `VMIN` and `VTIME`. */
function setRaw(lane: KernelLane, slave: number, vmin: number, vtime: number): void {
  const got = ioctlLane(lane, lane.wasi.descriptors, slave, TtyIoctl.TCGETS)
  expect(got.result).toBe(0)
  const termios = decodeTermios(got.output)
  termios.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
  termios.cc[TermiosCC.VMIN] = vmin
  termios.cc[TermiosCC.VTIME] = vtime
  const payload = new Uint8Array(TERMIOS_BYTES)
  encodeTermios(termios, payload)
  expect(ioctlLane(lane, lane.wasi.descriptors, slave, TtyIoctl.TCSETS, payload).result).toBe(0)
}

test(
  "a ready transfer on a terminal makes no kernel request",
  () =>
    withTtyLanes(async ({ a, aRequests, openPty }) => {
      const { master, slave } = openPty()
      setRaw(a, slave, 1, 0)
      aRequests.length = 0
      expect(writeText(a, slave, "o")).toBe(0)
      expect(readText(a, master, 1)).toEqual({ errno: 0, text: "o" })
      expect(writeText(a, master, "i")).toBe(0)
      expect(readText(a, slave, 1)).toEqual({ errno: 0, text: "i" })
      expect(aRequests).toEqual([])
    }),
  TEST_CAP_MS,
)

test(
  "a terminal write that may go in parts has the kernel hold the descriptor",
  () =>
    withTtyLanes(async ({ a, aRequests, openPty }) => {
      const { master, slave } = openPty()
      aRequests.length = 0
      expect(writeText(a, slave, "o".repeat(MAY_NOT_FIT))).toBe(0)
      expect(aRequests).toEqual([VfsOpcode.FCNTL_FD])
      expect(readText(a, master, 1)).toEqual({ errno: 0, text: "o" })
    }),
  TEST_CAP_MS,
)

test(
  "a terminal read that waits for VMIN bytes takes none before the kernel holds the descriptor",
  () =>
    withTtyLanes(async ({ a, aRequests, openPty }) => {
      const { master, slave } = openPty()
      // The read ends a tenth of a second after the last byte, or with the fourth.
      setRaw(a, slave, 4, 1)
      expect(writeText(a, master, "abc")).toBe(0)
      const end = a.wasi.descriptors.get(slave)!.resource as TtyEndpoint
      const chunk = new Uint8Array(4)
      expect(end.readReady([chunk])).toBe(-EAGAIN)
      aRequests.length = 0
      expect(readText(a, slave, 4)).toEqual({ errno: 0, text: "abc" })
      expect(aRequests).toEqual([VfsOpcode.FCNTL_FD])
      expect(writeText(a, master, "defg")).toBe(0)
      expect(readText(a, slave, 4)).toEqual({ errno: 0, text: "defg" })
      expect(aRequests).toEqual([VfsOpcode.FCNTL_FD])
    }),
  TEST_CAP_MS,
)
