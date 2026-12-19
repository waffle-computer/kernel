import { expect, test } from "bun:test"
import { EAGAIN, EBADF } from "../core/control/errno.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import {
  createOwnerTtyTransport,
  TTY_WRITE_MAX_BYTES,
  type TtyEndpoint,
} from "../proc/tty/endpoint.js"
import {
  decodeTermios,
  encodeTermios,
  TermiosCC,
  TermiosLFlag,
  TermiosOFlag,
  TERMIOS_BYTES,
  TTY_OUTPUT_CAP,
  TtyIoctl,
  type Termios,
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

/** The end of the terminal that descriptor `fd` of `lane` is. */
function terminalEnd(lane: KernelLane, fd: number): TtyEndpoint {
  return lane.wasi.descriptors.get(fd)!.resource as TtyEndpoint
}

/** Give the slave raw mode with these `VMIN` and `VTIME`. */
function setRaw(lane: KernelLane, slave: number, vmin: number, vtime: number): void {
  setTermios(lane, slave, (termios) => {
    termios.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
    termios.cc[TermiosCC.VMIN] = vmin
    termios.cc[TermiosCC.VTIME] = vtime
  })
}

function setTermios(lane: KernelLane, slave: number, change: (termios: Termios) => void): void {
  const got = ioctlLane(lane, lane.wasi.descriptors, slave, TtyIoctl.TCGETS)
  expect(got.result).toBe(0)
  const termios = decodeTermios(got.output)
  change(termios)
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
      const end = terminalEnd(a, slave)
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

test(
  "an empty terminal read with VMIN and VTIME 0 makes no kernel request, and poll reports no input",
  () =>
    withTtyLanes(async ({ a, aRequests, openPty }) => {
      const { master, slave } = openPty()
      setRaw(a, slave, 0, 0)
      aRequests.length = 0
      expect(readText(a, slave, 4)).toEqual({ errno: 0, text: "" })
      expect(aRequests).toEqual([])
      expect(terminalEnd(a, slave).readiness()).toMatchObject({
        readable: false,
        poll: PollEvent.POLLOUT,
      })
      expect(writeText(a, master, "i")).toBe(0)
      expect(readText(a, slave, 4)).toEqual({ errno: 0, text: "i" })
      // With a timer the read waits for it, and holds the descriptor meanwhile.
      setRaw(a, slave, 0, 1)
      aRequests.length = 0
      expect(readText(a, slave, 4)).toEqual({ errno: 0, text: "" })
      expect(aRequests).toEqual([VfsOpcode.FCNTL_FD])
    }),
  TEST_CAP_MS,
)

test(
  "a blocking terminal write asks the process owner first only when there is room for it",
  () =>
    withTtyLanes(async ({ a, openPty, owner, terminals }) => {
      const { master, slave, slot } = openPty()
      let asked = 0
      const transport = createOwnerTtyTransport(terminals, () => {
        asked++
        return { result: -EAGAIN, payload: new Uint8Array() }
      })
      const asks = (fd: number, count: number) => {
        asked = 0
        const end = transport.wrapEndpoint(terminalEnd(a, fd), 0)
        expect(end.writeWhole([new Uint8Array(count)])).toBeUndefined()
        return asked
      }
      expect(asks(slave, TTY_OUTPUT_CAP / 2)).toBe(1)
      expect(asks(slave, TTY_OUTPUT_CAP / 2 + 1)).toBe(0)
      // Without output processing a byte takes one byte of room.
      setTermios(a, slave, (termios) => (termios.oflag &= ~TermiosOFlag.OPOST))
      expect(asks(slave, TTY_WRITE_MAX_BYTES)).toBe(1)
      expect(writeText(a, slave, "o".repeat(MAY_NOT_FIT))).toBe(0)
      expect(asks(slave, TTY_OUTPUT_CAP - MAY_NOT_FIT)).toBe(1)
      expect(asks(slave, TTY_OUTPUT_CAP - MAY_NOT_FIT + 1)).toBe(0)
      // The slave reads nothing, so what the master types stays in its input.
      setRaw(a, slave, 1, 0)
      for (let part = 0; part < 3; part++)
        expect(writeText(a, master, "i".repeat(MAY_NOT_FIT))).toBe(0)
      const { masterIngressSpace } = terminals.readSlot(slot)
      expect(masterIngressSpace).toBeLessThan(MAY_NOT_FIT)
      expect(asks(master, masterIngressSpace)).toBe(1)
      expect(asks(master, masterIngressSpace + 1)).toBe(0)
      // Without a master a write of any length fails at once, so the owner answers it.
      a.wasi.descriptors.close(master)
      await owner.settled()
      expect(asks(slave, TTY_WRITE_MAX_BYTES)).toBe(1)
    }),
  TEST_CAP_MS,
)

test(
  "a ready call on a terminal that is gone asks the process owner, which fails it",
  () =>
    withTtyLanes(async ({ a, openPty, owner, terminals }) => {
      const { master, slave, slot } = openPty()
      let asked = 0
      const transport = createOwnerTtyTransport(terminals, () => {
        asked++
        return { result: -EBADF, payload: new Uint8Array() }
      })
      const ends = [master, slave].map((fd) => transport.wrapEndpoint(terminalEnd(a, fd), 0))
      a.wasi.descriptors.close(slave)
      a.wasi.descriptors.close(master)
      await owner.settled()
      expect(terminals.readSlot(slot).live).toBe(false)
      for (const end of ends) {
        asked = 0
        expect(end.readReady([new Uint8Array(1)])).toBe(-EBADF)
        expect(end.writeWhole([new Uint8Array(TTY_WRITE_MAX_BYTES)])).toBe(-EBADF)
        expect(asked).toBe(2)
      }
    }),
  TEST_CAP_MS,
)
