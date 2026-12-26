/** The calls on terminals of a program without code, and what stops in the middle of them. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { FILE_ACCESS, Signal } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import {
  Flush,
  Ioctl,
  Lflag,
  PtyFlag,
  TermiosWord,
} from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import { Master, Y } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { Disposition, P, T, Task, TERMINAL_BASE } from "../core.ts"
import { OTHER } from "../world.ts"
import { StillWaits } from "../still-waits.ts"
import { pageSide } from "./page-terminals.ts"
import { fillText, made, moved, read, setsid, waits, wordAt, write } from "./programs.ts"
import { terminalsOf } from "./with-terminals.ts"

const PROC = "runtime_proc"
/** Where a program has its settings and its answers. */
const [ANSWER, SETTINGS] = [256, 320] as const
export const [MASTER, SLAVE] = [0, 1] as const
/** The number of the first terminal that somebody makes. */
const FIRST = 0
const READ_WRITE = 3 << FILE_ACCESS
const OUT_RING = 32_768
/** What the page gets of the last output at once. */
const PIECE_BYTES = 8192
const [ROWS, COLUMNS] = [24, 80] as const

const ioctl = (h: Hand, fd: number, request: Ioctl, arg: number = ANSWER): number =>
  made(h, PROC, "tty_ioctl", fd, request, arg)
export function terminal(h: Hand, flags: number = PtyFlag.NOCTTY): void {
  made(h, PROC, "tty_openpt", 0, ANSWER)
  wordAt(h, ANSWER, 0)
  ioctl(h, MASTER, Ioctl.TIOCSPTLCK)
  made(h, PROC, "tty_open_peer", MASTER, flags, ANSWER)
}
/** The caller leads a session from the start, and this makes the terminal its. */
const own = (h: Hand): void => terminal(h, 0)
export const type = (h: Hand, keys: string): number => write(h, MASTER, fillText(h, keys))
export const print = (h: Hand, text: string): number => write(h, SLAVE, fillText(h, text))
/** Turns these bits of the settings over, as `tcsetattr` does it. */
function turn(h: Hand, bits: number, request: Ioctl): number {
  ioctl(h, SLAVE, Ioctl.TCGETS, SETTINGS)
  const at = SETTINGS + TermiosWord.LFLAG * 4
  wordAt(h, at, wordAt(h, at) ^ bits)
  return ioctl(h, SLAVE, request, SETTINGS)
}
/** What a child of the caller does in a Worker that is not lost. */
function inChild(h: Hand, act: () => void): Task {
  const { kernel, seat } = h.world
  const slot = kernel.fork(h.task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  kernel.setProc(slot, P.Worker, OTHER)
  const { task } = h
  const child = new Task(slot, kernel.proc(slot, P.Pid))
  seat.proc = child
  act()
  seat.proc = task
  return child
}
/** The caller gets a terminal of the page as its first descriptor. */
export function ofPage(h: Hand): void {
  const { kernel } = h.world
  const terminals = terminalsOf(kernel)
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
/** The caller has printed `text` on a terminal of the page, which is its first descriptor. */
function printedForPage(h: Hand, text: string): void {
  ofPage(h)
  write(h, 0, fillText(h, text))
}
/** Takes one piece of what was printed. The last one comes with the end of the terminal. */
function takeRest({ task, world: { kernel } }: Hand): void {
  const terminals = terminalsOf(kernel)
  if (kernel.core) return void kernel.core.takeRest(task.slot, FIRST)
  kernel.update(() => {
    terminals.line(FIRST).takeOutput(new Uint8Array(OUT_RING))
    terminals.hangUp(FIRST)
  })
}
/** The page takes all that it can see, and then `writer` fills the whole ring. It has no reason to wait. */
function hasAllRoom(h: Hand, writer: Task): readonly string[] {
  const { kernel, seat } = h.world
  pageSide(kernel).look(FIRST, new Uint8Array(OUT_RING))
  seat.proc = writer
  try {
    const errno = write(h, 0, OUT_RING)
    const count = moved(h)
    if (errno === 0 && count === OUT_RING) return []
    return [`the next one printed ${count} bytes and got error ${errno}`]
  } catch (error) {
    if (!(error instanceof StillWaits)) throw error
    error.over()
    return ["the page saw all that it can, and the next one waits for room"]
  }
}
const hears = (h: Hand, signal: Signal): void =>
  void h.world.kernel.dispose(h.task.slot, signal, Disposition.Handle, false)

/** Each is one change, or several that are whole in themselves. */
export const TERMINAL_STOPS: Readonly<Record<string, Stop>> = {
  "make a terminal": { call: (h) => made(h, PROC, "tty_openpt", 0, ANSWER) },
  "open the other side of a terminal": {
    prepare: (h) => {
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
    wakes: true,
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
  "the page makes a terminal that nobody sees": {
    call: ({ world: { kernel } }) => {
      if (kernel.core) return kernel.core.makeTerminal(ROWS, COLUMNS, 0, true)
      return kernel.update(() => terminalsOf(kernel).createForPage(ROWS, COLUMNS, 0, true))
    },
  },
  "the page opens the side of programs": {
    prepare: ({ world: { kernel } }) =>
      void kernel.update(() => terminalsOf(kernel).create(Master.PAGE, ROWS, COLUMNS)),
    call: ({ task, world: { kernel } }) => {
      if (kernel.core) return kernel.core.openSide(task.slot, FIRST, PtyFlag.NOCTTY)
      return kernel.update(() => terminalsOf(kernel).open(task.slot, FIRST, READ_WRITE, 0, false))
    },
  },
  "the page takes the last output, and hangs up": {
    prepare: (h) => printedForPage(h, "hello\n"),
    call: takeRest,
    wakes: true,
  },
  "the page takes a part of the last output": {
    prepare: (h) => printedForPage(h, "x".repeat(PIECE_BYTES + 1)),
    call: takeRest,
    wakes: true,
  },
}

interface TerminalEnd extends Required<Pick<Stop, "prepare" | "call">> {
  afterwards?(h: Hand): readonly string[]
}
/** Whoever prints after the lost one. */
const NEXT: { writer: Task | undefined } = { writer: undefined }
/** The Worker is lost in a call on a terminal, and its process ends then too. Somebody else has the other side, or the same one. */
export const TERMINAL_ENDS: Readonly<Record<string, TerminalEnd>> = {
  "close the master of somebody's terminal, and be lost": {
    prepare: (h) => {
      terminal(h)
      inChild(h, () => {
        hears(h, Signal.HUP)
        setsid(h)
        ioctl(h, SLAVE, Ioctl.TIOCSCTTY, 0)
        h.world.five.close(MASTER)
        waits(() => read(h, SLAVE, 100))
      })
      h.world.five.close(SLAVE)
    },
    call: (h) => h.world.five.close(MASTER),
  },
  "close the only side that somebody reads from, and be lost": {
    prepare: (h) => {
      terminal(h)
      inChild(h, () => {
        h.world.five.close(SLAVE)
        waits(() => read(h, MASTER, 100))
      })
    },
    call: (h) => h.world.five.close(SLAVE),
  },
  "print for the page, and be lost": {
    prepare: (h) => {
      ofPage(h)
      NEXT.writer = inChild(h, () => {})
    },
    call: (h) => write(h, 0, fillText(h, "last!")),
    afterwards: (h) => hasAllRoom(h, NEXT.writer!),
  },
}
