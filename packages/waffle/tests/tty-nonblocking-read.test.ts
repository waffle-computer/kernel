import { expect, test } from "bun:test"
import { EAGAIN } from "../core/control/errno.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import type { TtyEndpoint } from "../proc/tty/endpoint.js"
import {
  decodeTermios,
  encodeTermios,
  TermiosCC,
  TermiosLFlag,
  TERMIOS_BYTES,
  TtyIoctl,
} from "../proc/tty/table.js"
import type { KernelLane } from "./fixtures/kernel-lane.js"
import { ioctlLane } from "./fixtures/relay-lane-ops.js"
import { readText, TEST_CAP_MS, writeText } from "./fixtures/relay-lanes.js"
import { withTtyLanes } from "./fixtures/tty-lanes.js"

// A read with O_NONBLOCK of a terminal, as Linux 7.2 answers it: the results below are the output
// of a C program run there. EAGAIN means the read would have waited, so a raw terminal with VMIN
// and VTIME 0, whose reads never wait, answers 0 bytes when it is empty.

interface Expected {
  /** What the read returned, or `EAGAIN` as undefined. */
  readonly read?: string
  /** Whether poll reported POLLIN before the read. */
  readonly polled: boolean
}

const NOT_READY: Expected = { polled: false }
const ready = (read: string): Expected => ({ read, polled: true })
/** Less than VMIN, with no timer to end the wait: not ready, but a nonblocking read takes it. */
const short = (read: string): Expected => ({ read, polled: false })

/** What the master typed before the read. */
const INPUTS = ["", "a", "a\n"] as const

const RAW: readonly (readonly [vmin: number, vtime: number, ...results: Expected[]])[] = [
  [0, 0, short(""), ready("a"), ready("a\n")],
  [0, 1, NOT_READY, ready("a"), ready("a\n")],
  [1, 0, NOT_READY, ready("a"), ready("a\n")],
  [1, 1, NOT_READY, ready("a"), ready("a\n")],
  [3, 0, NOT_READY, short("a"), short("a\n")],
  [3, 1, NOT_READY, ready("a"), ready("a\n")],
]
/** Canonical mode reads whole lines and ignores VMIN and VTIME. */
const CANONICAL = [NOT_READY, NOT_READY, ready("a\n")]

function setMode(
  lane: KernelLane,
  slave: number,
  canonical: boolean,
  vmin: number,
  vtime: number,
): void {
  const got = ioctlLane(lane, lane.wasi.descriptors, slave, TtyIoctl.TCGETS)
  expect(got.result).toBe(0)
  const termios = decodeTermios(got.output)
  termios.lflag &= ~(TermiosLFlag.ICANON | TermiosLFlag.ECHO)
  if (canonical) termios.lflag |= TermiosLFlag.ICANON
  termios.cc[TermiosCC.VMIN] = vmin
  termios.cc[TermiosCC.VTIME] = vtime
  const payload = new Uint8Array(TERMIOS_BYTES)
  encodeTermios(termios, payload)
  expect(ioctlLane(lane, lane.wasi.descriptors, slave, TtyIoctl.TCSETS, payload).result).toBe(0)
}

for (const canonical of [false, true]) {
  test(
    `a nonblocking read of a ${canonical ? "canonical" : "raw"} terminal returns what Linux returns`,
    () =>
      withTtyLanes(async ({ a, openPty }) => {
        for (const [vmin, vtime, ...raw] of RAW) {
          const expected = canonical ? CANONICAL : raw
          for (const [index, input] of INPUTS.entries()) {
            const { master, slave } = openPty()
            setMode(a, slave, canonical, vmin, vtime)
            expect(a.call("fd_fdstat_set_flags", slave, FDFLAG_NONBLOCK)).toBe(0)
            if (input) expect(writeText(a, master, input)).toBe(0)
            const end = a.wasi.descriptors.get(slave)!.resource as TtyEndpoint
            const polled = end.readiness().readable
            const { errno, text } = readText(a, slave, 4)
            if (errno !== 0) expect(errno).toBe(EAGAIN)
            const got: Expected = errno === 0 ? { read: text, polled } : { polled }
            expect({ vmin, vtime, input, ...got }).toEqual({
              vmin,
              vtime,
              input,
              ...expected[index]!,
            })
            a.wasi.descriptors.close(slave)
            a.wasi.descriptors.close(master)
          }
        }
      }),
    TEST_CAP_MS,
  )
}
