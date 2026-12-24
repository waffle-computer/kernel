/** The calls on terminals of a program without code, and what stops in the middle of them. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { FILE_ACCESS } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { terminalsOf } from "../../../kernel/core-ts/terminals/install.ts"
import { Flush, Ioctl, Lflag, TermiosWord } from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { Master, Y } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { PtyFlag } from "../../../kernel/core-ts/terminals/terminal-calls.ts"
import { Disposition, Signal, T, Task, TERMINAL_BASE, P } from "../core.ts"
import { OTHER } from "../world.ts"
import { made, putText, read, waits, wordAt, write } from "./programs.ts"

const PROC = "runtime_proc"
/** Where a program has its settings and its answers. */
const [ANSWER, SETTINGS] = [256, 320] as const
export const [MASTER, SLAVE] = [0, 1] as const
/** The number of the first terminal that somebody makes. */
const FIRST = 0
const READ_WRITE = 3 << FILE_ACCESS
const OUT_RING = 32_768
const [ROWS, COLUMNS] = [24, 80] as const

const ioctl = (h: Hand, fd: number, request: Ioctl, arg = ANSWER): number =>
  made(h, PROC, "tty_ioctl", fd, request, arg)
export function terminal(h: Hand, flags: number = PtyFlag.NOCTTY): void {
  made(h, PROC, "tty_openpt", 0, ANSWER)
  wordAt(h, ANSWER, 0)
  ioctl(h, MASTER, Ioctl.TIOCSPTLCK)
  made(h, PROC, "tty_open_peer", MASTER, flags, ANSWER)
}
/** The caller leads a session, and the terminal is its. */
function own(h: Hand): void {
  const error = h.world.calls.setsid(h.task)
  if (error < 0) throw new Error(`setsid: ${error}`)
  terminal(h, 0)
}
export const type = (h: Hand, keys: string): number => write(h, MASTER, putText(h, keys))
export const print = (h: Hand, text: string): number => write(h, SLAVE, putText(h, text))
/** Turns these bits of the settings over, as `tcsetattr` does it. */
function turn(h: Hand, bits: number, request: Ioctl): number {
  ioctl(h, SLAVE, Ioctl.TCGETS, SETTINGS)
  const at = SETTINGS + TermiosWord.LFLAG * 4
  wordAt(h, at, wordAt(h, at) ^ bits)
  return ioctl(h, SLAVE, request, SETTINGS)
}
/** What a child of the caller does in a Worker that is not lost. */
function inChild(h: Hand, act: () => void): void {
  const { kernel, seat } = h.world
  const slot = kernel.fork(h.task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  kernel.setProc(slot, P.Worker, OTHER)
  const { task } = h
  seat.proc = new Task(slot, kernel.proc(slot, P.Pid))
  act()
  seat.proc = task
}
/** The caller gets a terminal of the page as its first descriptor. */
function ofPage(h: Hand): void {
  const { calls, kernel } = h.world
  const terminals = terminalsOf(kernel)
  calls.setsid(h.task)
  kernel.update(() => {
    terminals.create(Master.PAGE, ROWS, COLUMNS)
    terminals.open(h.task.slot, FIRST, READ_WRITE, 0, true)
  })
}
/** What the page asks for while somebody else has the lock. */
function pageAsks(h: Hand, word: Y, value: number): void {
  Atomics.store(h.world.words, TERMINAL_BASE + FIRST * T.WORDS + word, value)
  terminalsOf(h.world.kernel).note(FIRST)
}
const hears = (h: Hand, signal: Signal): void =>
  void h.world.kernel.dispose(h.task.slot, signal, Disposition.Handle, false)

/** Each is one change, or several that are whole in themselves. */
export const TERMINAL_STOPS: Readonly<Record<string, Stop>> = {
  "make a terminal": { call: (h) => made(h, PROC, "tty_openpt", 0, ANSWER) },
  "open the other side of a terminal": {
    prepare: (h) => {
      h.world.calls.setsid(h.task)
      made(h, PROC, "tty_openpt", 0, ANSWER)
      wordAt(h, ANSWER, 0)
      ioctl(h, MASTER, Ioctl.TIOCSPTLCK)
    },
    call: (h) => made(h, PROC, "tty_open_peer", MASTER, 0, ANSWER),
  },
  "type a line that somebody waits for": {
    prepare: (h) => {
      terminal(h)
      inChild(h, () => waits(() => read(h, SLAVE, 100)))
    },
    call: (h) => type(h, "hello\r"),
    several: true,
  },
  "type an interrupt after half a line": {
    prepare: (h) => {
      hears(h, Signal.INT)
      own(h)
      type(h, "half a li")
    },
    call: (h) => type(h, "\x03ne\r"),
    several: true,
  },
  "read a line": {
    prepare: (h) => {
      terminal(h)
      type(h, "hello\r")
    },
    call: (h) => read(h, SLAVE, 100),
    several: true,
  },
  "read a terminal that has nothing yet": {
    prepare: terminal,
    call: (h) => waits(() => read(h, SLAVE, 100)),
  },
  "print a line": { prepare: terminal, call: (h) => print(h, "hello\n"), several: true },
  "print when there is no room": {
    prepare: (h) => {
      terminal(h)
      write(h, SLAVE, OUT_RING - 1)
    },
    call: (h) => waits(() => write(h, SLAVE, 5000)),
    several: true,
  },
  "look at output, and let somebody print": {
    prepare: (h) => {
      terminal(h)
      write(h, SLAVE, OUT_RING - 1)
      inChild(h, () => waits(() => write(h, SLAVE, 5000)))
    },
    call: (h) => read(h, MASTER, 5000, 5000, 5000, 5000),
    several: true,
  },
  "set a terminal, and throw its input away": {
    prepare: (h) => {
      terminal(h)
      type(h, "one\rhalf")
    },
    call: (h) => turn(h, Lflag.ECHO, Ioctl.TCSETSF),
    several: true,
  },
  "throw away what somebody has typed": {
    prepare: (h) => {
      terminal(h)
      type(h, "one\rhalf")
    },
    call: (h) => ioctl(h, SLAVE, Ioctl.TCFLSH, Flush.BOTH),
    several: true,
  },
  "give the terminal of a session up": {
    prepare: (h) => {
      hears(h, Signal.HUP)
      own(h)
      inChild(h, () => {})
    },
    call: (h) => ioctl(h, SLAVE, Ioctl.TIOCNOTTY),
  },
  "do what the page asks of a terminal": {
    prepare: (h) => {
      hears(h, Signal.WINCH)
      hears(h, Signal.HUP)
      ofPage(h)
      pageAsks(h, Y.AskedSize, (50 << 16) | 133)
      pageAsks(h, Y.AskedEnd, 1)
    },
    call: (h) => write(h, 0, 100),
    several: true,
  },
}
