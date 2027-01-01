/**
 * How the calls on terminals wait: what ends a wait, time limits, handlers in the middle of a call, and who may print.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/terminal-waits.ts [CASE...]`.
 */
import { endProcess } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import {
  Cc,
  CC_BYTE,
  defaultTermios,
  Flush,
  Ioctl,
  Lflag,
  PtyFlag,
} from "../../../kernel/tables/termios.ts"
import { L, Master, Y, PTMX, PTY_MAJOR, RINGS } from "../../../kernel/tables/terminal.ts"
import { ENXIO, Open, FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import {
  FD_CLOEXEC,
  G,
  Signal,
  Errno,
  P,
  ProcState,
  T,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { TERMINAL_BASE } from "../core.ts"
import { jumpOut } from "../still-waits.ts"
import { stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, onWaits, runCases } from "./findings.ts"
import { childOf, secondThread, thread } from "./relatives.ts"
import { toRead, toWrite } from "./polling.ts"
import { Asleep, BUFFER, OUT, Program } from "./program.ts"
import { kill, Rights } from "./programs.ts"
import { chooseCore } from "./version.ts"
import {
  isOpen,
  leaveNote,
  makeForPage,
  makeTerminal,
  openSide,
  pageSide,
  takeRest,
  terminalWord,
  typesUnseen,
} from "./page-terminals.ts"
import { pageBeside } from "./page-world.ts"
import { raw } from "./with-terminals.ts"

/** What a program's dispatcher answers after a handler, and after one with `SA_RESTART`. */
const RAN = 1
const RAN_AND_RESTARTS = 1 | 2
const OUT_RING = RINGS.out
/** So much can be printed while another program types. */
const PRINTS = RINGS.out - RINGS.echo
/** So much may be typed that no rule has seen yet. */
const KEY_RING = 8192
const TENTH_MS = 100
/** The unit of the longest time that a terminal can be told. */
const LONGEST = 255
const FIRST = 0
const USR1 = 10

/** Names of a new terminal, of the first one and of one that nobody has made. */
const [NEW, SIDE, NO_SIDE] = ["/dev/ptmx", "/dev/first", "/dev/second"] as const

/** That the kernel's module made all of these calls. */
function isInRust(f: Findings, { world: { kernel } }: Hand, ...others: readonly string[]): void {
  if (!(kernel.core instanceof CheckedCore)) return
  const { calls } = kernel.core.tally
  for (const name of ["fd_read", "fd_write", "tty_ioctl", "tty_openpt"].concat(others))
    f.equal(`${name}, calls in TypeScript`, calls[name]!.missed, 0)
}
/** From now on another process makes the program's calls. It has the same open files, and a thread has only one call at a time. */
const byChild = (h: Hand, program: Program): Task => (program.by = childOf(h, h.task, WORKER))
/** Somebody sets `O_NONBLOCK` while others wait, and then everybody looks again, as when the page ends a Worker that rests. */
function setsFlagLate(f: Findings, h: Hand, by: Task, fd: number): void {
  f.equal("set the flag", h.world.by.setFlags(by, fd, FdFlag.NONBLOCK), 0)
  h.world.kernel.starve(false)
}
/** A shell with the terminal of its session, and a job of it in the background, for which there is a line already. */
function jobInBackground(
  f: Findings,
  h: Hand,
): { shell: Program; slave: number; job: Task; program: Program } {
  const [shell, program] = [new Program(h), new Program(h)]
  h.world.by.expectSessionLeader(h.task)
  const [master, slave] = shell.terminal()
  const job = childOf(h, h.task, WORKER)
  h.world.by.setGroup(h.task, job.pid, job.pid)
  program.by = job
  f.equal("type", shell.writeText(master, "for the job\r"), 0)
  return { shell, slave, job, program }
}
/** The handler of `signal` runs `act`. Answers how often it ran. */
function handles(
  h: Hand,
  program: Program,
  signal: number,
  answer: number,
  act = (): void => {},
): () => number {
  const { slot } = program.by ?? h.task
  h.world.by.setSignal(program.by ?? h.task, signal, SignalMode.HANDLE)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (h.world.signals.claimSignal(slot) !== signal) return 0
    handled++
    act()
    return answer
  }
  return () => handled
}
/** What a `read` on the terminal behind this master waits for. */
function leastOf(program: Program, master: number): number | string {
  const answer = program.ioctl(master, Ioctl.TCGETS)
  return answer === 0 ? program.bytes[OUT + CC_BYTE + Cc.MIN]! : `errno ${answer}`
}
/** A program that a signal ends at once, with the last use of a deleted file. */
function endsAtOnce(f: Findings, h: Hand): void {
  const { kernel } = h.world
  const program = new Program(h)
  const task = (program.by = childOf(h, h.task, WORKER))
  f.equal("open", program.open("/open/a", Rights.READ), 0)
  h.unlink("/open/a")
  thread(h, task, true)
  endProcess(kernel, task.slot, THREAD_OVER)
}
type Four = [Program, Program, Program, Program]
/** Longer than what the page takes at once, and no two places in it look alike. */
const LAST = Array.from({ length: 2000 }, (_, i) => String(i).padStart(5, "0")).join("")
/** The page beside the program, which types and looks while another Worker has the lock. */
function pageMeanwhile(h: Hand) {
  const { kernel } = pageBeside(h.world)
  kernel.mutex.mayPark = false
  const terminals = pageSide(kernel)
  const look = (most: number): string => {
    const into = new Uint8Array(most)
    return new TextDecoder().decode(into.subarray(0, terminals.look(FIRST, into)))
  }
  /** All that is left, piece by piece. The last piece comes with the end of the terminal. */
  const drain = (): string => {
    let text = ""
    while (isHeld(h)) {
      text += new TextDecoder().decode(takeRest(kernel, h.task.slot, FIRST))
      if (text.length > OUT_RING)
        throw new Error(
          `nobody prints, and the page gets ${text.length} bytes from a ring of ${OUT_RING}`,
        )
    }
    return text
  }
  const type = (keys: string): number => terminals.type(FIRST, new TextEncoder().encode(keys))
  return { terminals, look, drain, type }
}
/** The page pastes until there is no room. Nobody reads, so the terminal takes no more than its rings hold. */
function pasteAll(page: ReturnType<typeof pageSide>, keys: Uint8Array): void {
  let typed = 0
  for (let count = page.type(FIRST, keys); count > 0; count = page.type(FIRST, keys)) {
    typed += count
    if (typed > RINGS.raw + RINGS.read)
      throw new Error(`nobody reads, and the terminal takes ${typed} keys`)
  }
  if (typed === 0) throw new Error("the terminal takes no keys")
}
/** Whether the page still has the terminal. */
const isHeld = ({ world: { kernel } }: Hand): boolean =>
  terminalWord(kernel, FIRST, Y.Master) === Master.PAGE
/** A program has printed `LAST` on a terminal of the page, and its child is about to read there. */
function printedAndRead(f: Findings) {
  const h = new Hand(false)
  const [program, reader] = [new Program(h), new Program(h)]
  const fd = pageTerminal(h, false)
  byChild(h, reader)
  program.ioctl(fd, Ioctl.TCSETS, raw(1, 0))
  f.equal("print", program.writeText(fd, LAST), 0)
  /** The page does `act` while another Worker has the lock, who then finds the note. */
  const whileLocked = (act: () => void): void => {
    const { words, mutex, worker } = h.other.kernel
    mutex.take()
    act()
    f.equal("who has the lock", mutex.holder, worker + 1)
    f.equal("the note", words[G.Notes], 1 << FIRST)
    mutex.drop()
    f.equal("the note afterwards", words[G.Notes], 0)
  }
  return { h, program, reader, fd, page: pageMeanwhile(h), whileLocked }
}
/** What a new terminal has. */
const settings = (): Uint8Array => new Uint8Array(defaultTermios().buffer)
/** The descriptor of a terminal that the page shows. */
const pageTerminal = ({ task, world: { kernel } }: Hand, takes: boolean): number =>
  makeForPage(kernel, task.slot, takes)
const word = (value: number): Uint8Array => new Uint8Array(Int32Array.of(value).buffer)
/** Until when the program sleeps, in milliseconds from now on. */
const sleepsFor = (task: Task): number => task.deadline - performance.now()
const isAbout = (milliseconds: number, wanted: number): boolean =>
  milliseconds > wanted - 10_000 && milliseconds <= wanted
/** What a thread's call on a terminal has left in its row. */
const left = (h: Hand, { slot }: Task): string =>
  [P.TtyUntil, P.TtyUntil + 1, P.TtyCall, P.Uses]
    .map((field) => h.world.kernel.proc(slot, field))
    .join()
const NOTHING_LEFT = "0,0,0,0"
/** A raw terminal has room for three of these before somebody reads them. */
const PIECE = 4096
/** What a call answers, or that its program ends there. */
async function answerOf(call: Promise<number>): Promise<number | string> {
  try {
    return await call
  } catch (error) {
    if (error === LEAVE) return "it leaves"
    throw error
  }
}
/** Makes a call that would sleep. A handler jumps out of it there. */
function endsInWait(f: Findings, what: string, program: Program, call: () => unknown): void {
  program.onPark = () => {
    throw new Asleep("it waits")
  }
  f.equal(`${what} has to wait`, call(), undefined)
  jumpOut(program.place.seat)
}

const cases: Readonly<Record<string, Case>> = {
  "a line ends a read that waits, and half of one does not"(f) {
    const h = new Hand(false)
    const [shell, typist] = [new Program(h), new Program(h)]
    const [master, slave] = shell.terminal(PtyFlag.NOCTTY)
    byChild(h, typist)
    const waits = onWaits(
      shell,
      { unheard: () => f.equal("type half a line", typist.writeText(master, "hal"), 0) },
      () => f.equal("type the rest", typist.writeText(master, "f\rmore"), 0),
    )
    f.equal("read", shell.readText(slave), "half\n")
    f.equal("waits", waits(), 2)
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "another thread puts another file in the place of the terminal that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, typist] = [new Program(h), new Program(h)]
    const [master, slave] = reader.terminal(PtyFlag.NOCTTY)
    reader.pipe()
    const other = (typist.by = secondThread(h))
    onWaits(reader, () => {
      f.equal("dup2", h.world.by.dup(other, 2, slave, true, false), slave)
      f.equal("type", typist.writeText(master, "for the first\r"), 0)
    })
    f.equal("read", reader.readText(slave), "for the first\n")
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a time limit without a least count runs from the start of the read"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [, slave] = program.terminal(PtyFlag.NOCTTY)
    program.ioctl(slave, Ioctl.TCSETS, raw(0, 1))
    let waits = 0
    program.onPark = () => void waits++
    const begin = performance.now()
    f.equal("read", program.readText(slave), "")
    f.isTrue("it was over too soon", performance.now() - begin >= TENTH_MS - 0.01)
    f.isTrue("it did not wait", waits > 0)
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    program.ioctl(slave, Ioctl.TCSETS, raw(0, LONGEST))
    let until = 0
    onWaits(
      program,
      () => {
        until = h.task.deadline
        h.world.wakes.wakeProcess(h.task.slot)
      },
      () => {
        f.equal("until when it waits after a wake for nothing", h.task.deadline, until)
        throw new Asleep("it waits")
      },
    )
    f.equal("a read that nobody answers", program.readText(slave), "waits")
    f.isWhole(h)
    isInRust(f, h)
  },
  "a time limit with a least count begins anew with each byte"(f) {
    const h = new Hand(false)
    const [program, typist] = [new Program(h), new Program(h)]
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    byChild(h, typist)
    program.ioctl(slave, Ioctl.TCSETS, raw(3, LONGEST))
    const sleeps: number[] = []
    const next = (act: () => void) => () => {
      sleeps.push(sleepsFor(h.task))
      act()
    }
    let until = 0
    onWaits(
      program,
      next(() => void typist.writeText(master, "a")),
      next(() => {
        until = h.task.deadline
        h.world.wakes.wakeProcess(h.task.slot)
      }),
      next(() => {
        f.equal("until when it waits after a wake for nothing", h.task.deadline, until)
        const begin = performance.now()
        while (performance.now() - begin < 2);
        typist.writeText(master, "b")
      }),
      next(() => {
        f.isTrue("the second byte does not begin the time anew", h.task.deadline > until + 1)
        typist.writeText(master, "c")
      }),
    )
    f.equal("read", program.readText(slave), "abc")
    const [first = 0, second = 0] = sleeps
    f.equal("the first wait is without end", first, Infinity)
    f.isTrue(`the second is ${second} ms`, isAbout(second, LONGEST * TENTH_MS))
    program.ioctl(slave, Ioctl.TCSETS, raw(3, 1))
    f.equal("type", typist.writeText(master, "xy"), 0)
    program.onPark = () => {}
    f.equal("fewer than it wants, once the time is over", program.readText(slave), "xy")
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a handler reads the same terminal with a time of its own"(f) {
    const h = new Hand(false)
    const [program, inside, typist] = [new Program(h), new Program(h), new Program(h)]
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    byChild(h, typist)
    program.ioctl(slave, Ioctl.TCSETS, raw(3, LONGEST))
    const handled = handles(h, program, USR1, RAN_AND_RESTARTS, () => {
      f.equal("what the handler finds", left(h, h.task), NOTHING_LEFT)
      onWaits(inside, () => {
        f.equal("until when the handler's read waits", h.task.deadline, Infinity)
        typist.writeText(master, "in it")
      })
      f.equal("read in the handler", inside.readText(slave), "in it")
      f.equal("what the handler leaves", left(h, h.task), NOTHING_LEFT)
    })
    onWaits(
      program,
      () => void h.world.signals.kill(h.task.pid, USR1),
      () => {
        f.equal("until when the read waits after the handler", h.task.deadline, Infinity)
        typist.writeText(master, "after")
      },
    )
    f.equal("read", program.readText(slave), "after")
    f.equal("handlers that ran", handled(), 1)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a handler ends a raw read with the bytes that it has"(f) {
    const h = new Hand(false)
    const [program, typist] = [new Program(h), new Program(h)]
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    byChild(h, typist)
    program.ioctl(slave, Ioctl.TCSETS, raw(4, 0))
    const handled = handles(h, program, USR1, RAN_AND_RESTARTS)
    onWaits(
      program,
      () => void typist.writeText(master, "ab"),
      () => void h.world.signals.kill(h.task.pid, USR1),
    )
    f.equal("read", program.readText(slave), "ab")
    f.equal("handlers that ran", handled(), 1)
    f.equal("type", typist.writeText(master, "cdef"), 0)
    f.equal("the next read", program.readText(slave), "cdef")
    f.equal("what the calls leave", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a stopped process begins a read without bytes anew, and one with bytes ends"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    const [master, slave] = other.terminal(PtyFlag.NOCTTY)
    const child = byChild(h, program)
    const stops = (then: () => void) => () => {
      h.world.signals.kill(child.pid, Signal.STOP)
      then()
      h.world.signals.kill(child.pid, Signal.CONT)
    }
    other.ioctl(slave, Ioctl.TCSETS, raw(4, 0))
    onWaits(
      program,
      stops(() => {
        other.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
        other.writeText(master, "a")
      }),
    )
    f.equal("with the settings that it finds afterwards", program.readText(slave), "a")
    other.ioctl(slave, Ioctl.TCSETS, raw(4, 0))
    onWaits(
      program,
      () => void other.writeText(master, "ab"),
      stops(() => {}),
    )
    f.equal("with two of four", program.readText(slave), "ab")
    f.equal("what the calls leave", left(h, child), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a read that waits keeps the least count and the time that it began with"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    byChild(h, other)
    const changes = (least: number, tenths: number) => () => {
      other.ioctl(slave, Ioctl.TCSETS, raw(least, tenths))
      other.writeText(master, "a")
    }
    program.ioctl(slave, Ioctl.TCSETS, raw(3, 0))
    onWaits(program, changes(1, 0), changes(0, 1), () => {
      f.equal("until when it waits", h.task.deadline, Infinity)
      other.writeText(master, "bc")
    })
    f.equal("three at least", program.readText(slave), "aabc")
    program.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    onWaits(program, changes(200, 0))
    f.equal("one at least", program.readText(slave), "a")
    program.ioctl(slave, Ioctl.TCSETS, raw(3, LONGEST))
    onWaits(program, changes(3, 0), () => {
      f.isTrue("its time is not its own", isAbout(sleepsFor(h.task), LONGEST * TENTH_MS))
      other.writeText(master, "bc")
    })
    f.equal("three at least, with a time", program.readText(slave), "abc")
    f.equal("what the calls leave", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a read that waits goes on when the flag for no waits is set and somebody wakes it for nothing"(
    f,
  ) {
    const h = new Hand(false)
    const [reader, typist] = [new Program(h), new Program(h)]
    const [master, slave] = reader.terminal(PtyFlag.NOCTTY)
    const other = byChild(h, typist)
    const waits = onWaits(
      reader,
      () => setsFlagLate(f, h, other, slave),
      () => h.world.kernel.starve(false),
      () => f.equal("type", typist.writeText(master, "line\r"), 0),
    )
    f.equal("read", reader.readText(slave), "line\n")
    f.equal("waits", waits(), 3)
    f.equal("the next read", reader.readText(slave), `errno ${Errno.AGAIN}`)
    f.equal("what the calls leave", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "the flag for no waits ends a read that input has woken, and that finds none"(f) {
    const h = new Hand(false)
    const [reader, typist] = [new Program(h), new Program(h)]
    const [master, slave] = reader.terminal(PtyFlag.NOCTTY)
    const other = byChild(h, typist)
    onWaits(reader, () => {
      f.equal("type", typist.writeText(master, "line\r"), 0)
      f.equal("throw it away", typist.ioctl(slave, Ioctl.TCFLSH, Flush.INPUT), 0)
      setsFlagLate(f, h, other, slave)
    })
    f.equal("read", reader.readText(slave), `errno ${Errno.AGAIN}`)
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a read that begins anew after a handler sees the flag for no waits that this has set"(f) {
    const h = new Hand(false)
    const [reader, typist] = [new Program(h), new Program(h)]
    const [, slave] = reader.terminal(PtyFlag.NOCTTY)
    const other = byChild(h, typist)
    const handled = handles(h, reader, USR1, RAN_AND_RESTARTS, () =>
      setsFlagLate(f, h, other, slave),
    )
    onWaits(reader, () => void h.world.signals.kill(h.task.pid, USR1))
    f.equal("read", reader.readText(slave), `errno ${Errno.AGAIN}`)
    f.equal("handlers that ran", handled(), 1)
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a long write goes on when the flag for no waits is set and somebody wakes it for nothing"(f) {
    const h = new Hand(false)
    const [writer, looker] = [new Program(h), new Program(h)]
    const [master, slave] = writer.terminal(PtyFlag.NOCTTY)
    const other = byChild(h, looker)
    const waits = onWaits(
      writer,
      () => setsFlagLate(f, h, other, slave),
      () => f.equal("make room", looker.readText(master, 20_000).length, 20_000),
    )
    f.equal("write", writer.writeText(slave, "x".repeat(PRINTS + 100)), 0)
    f.equal("its count", writer.moved, PRINTS + 100)
    f.equal("waits", waits(), 2)
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a write that waits for its turn goes on when the flag for no waits is set"(f) {
    const h = new Hand(false)
    const [one, two, looker] = [new Program(h), new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    const other = byChild(h, looker)
    const second = (two.by = secondThread(h))
    one.list([BUFFER, PRINTS + 100])
    f.equal("a long write", one.write(slave), undefined)
    const waits = onWaits(
      two,
      () => setsFlagLate(f, h, other, slave),
      () => {
        f.equal("make room", looker.readText(master, 20_000).length, 20_000)
        // A handler jumps out of the long write.
        jumpOut(one.place.seat)
      },
    )
    f.equal("write", two.writeText(slave, "b"), 0)
    f.equal("waits", waits(), 2)
    f.equal("what the call leaves", left(h, second), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a write that may not wait ends with a part, also when a poll for room has ended without an answer"(
    f,
  ) {
    const h = new Hand(false)
    const [writer, looker] = [new Program(h), new Program(h)]
    const [master, slave] = writer.terminal(PtyFlag.NOCTTY)
    const other = byChild(h, looker)
    f.equal("fill it", writer.writeText(slave, "x".repeat(PRINTS)), 0)
    endsInWait(f, "a poll for room", writer, () => writer.poll(toWrite(slave)))
    // Too little for the poll, so nobody takes the thread off the list.
    f.equal("room for one byte", looker.readText(master, 1), "x")
    f.equal("set the flag", h.world.by.setFlags(other, slave, FdFlag.NONBLOCK), 0)
    f.equal("write", writer.writeText(slave, "yz"), 0)
    f.equal("its count", writer.moved, 1)
    f.equal("what the calls leave", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a read that began in the foreground stays the first in the line"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const shell = new Program(h)
    h.world.by.expectSessionLeader(h.task)
    const [master, slave] = shell.terminal()
    const job = childOf(h, h.task, WORKER)
    h.world.by.setGroup(h.task, job.pid, job.pid)
    const program = new Program(h)
    program.by = job
    f.equal("tcsetpgrp", shell.ioctl(slave, Ioctl.TIOCSPGRP, word(job.pid)), 0)
    // The shell takes the foreground back from the background, where that would stop it.
    h.world.by.setSignal(h.task, Signal.TTOU, SignalMode.IGNORE)
    onWaits(program, () => {
      f.equal("back", shell.ioctl(slave, Ioctl.TIOCSPGRP, word(h.task.pid)), 0)
      f.equal("type", shell.writeText(master, "one\r"), 0)
    })
    f.equal("read", program.readText(slave), "one\n")
    f.equal("nobody stopped it", kernel.isStopped(job.slot), false)
    f.isWhole(h)
    isInRust(f, h)
  },
  "who waits first gets the line, whoever looks first"(f) {
    const h = new Hand(false)
    const [one, other] = [new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    byChild(h, other)
    onWaits(one, () => {
      f.equal("type", other.writeText(master, "line\r"), 0)
      f.equal("the other one", other.readText(slave), "waits")
    })
    f.equal("read", one.readText(slave), "line\n")
    f.equal("type the next", other.writeText(master, "next\r"), 0)
    f.equal("the other one again", other.readText(slave), "next\n")
    f.equal("who has the turn", terminalWord(h.world.kernel, FIRST, Y.Reader), 0)
    f.equal("what the calls leave", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a hang-up ends a read and a write that wait"(f) {
    const h = new Hand(false)
    const [reader, writer, typist] = [new Program(h), new Program(h), new Program(h)]
    const [master, slave] = reader.terminal(PtyFlag.NOCTTY)
    byChild(h, typist)
    reader.close(master)
    onWaits(reader, () => f.equal("close", typist.close(master), 0))
    f.equal("read", reader.readText(slave), `errno ${Errno.IO}`)
    f.equal("the next read is at the end", reader.readText(slave), "")
    const [again, other] = writer.terminal(PtyFlag.NOCTTY)
    byChild(h, typist)
    writer.close(again)
    writer.list([BUFFER, PRINTS])
    f.equal("fill it", writer.write(other), 0)
    writer.list([BUFFER, 100])
    onWaits(writer, () => f.equal("close", typist.close(again), 0))
    f.equal("write", writer.write(other), Errno.IO)
    f.equal("what the calls leave", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "the line is shown again at once, and not a part of it before there is room for all"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const page = pageSide(h.world.kernel)
    const fd = pageTerminal(h, false)
    const type = (keys: string): number => page.type(FIRST, new TextEncoder().encode(keys))
    f.equal("type", type("some words"), 10)
    const text = "x".repeat(OUT_RING - "some words^R\r\nsome".length)
    f.equal("print", program.writeText(fd, text), 0)
    f.equal("type the key", type("\x12"), 1)
    let seen = ""
    const part = new Uint8Array(20_000)
    for (let count = page.look(FIRST, part); count > 0; count = page.look(FIRST, part))
      seen += new TextDecoder().decode(part.subarray(0, count))
    f.isTrue("what can be read", seen === `some words${text}^R\r\nsome words`)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a poll for room sleeps while somebody else prints"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [one, other] = [new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    const { slot } = byChild(h, other)
    const text = "a".repeat(PRINTS + 100)
    let wouldSleep = false
    onWaits(one, () => {
      f.equal("a little room", other.readText(master, 10).length, 10)
      other.onPark = () => {
        wouldSleep = kernel.proc(slot, P.Wake) === kernel.parkedAt
        throw new Asleep("it waits")
      }
      f.equal("poll", other.poll(toWrite(slave)), undefined)
      jumpOut(other.place.seat)
      f.equal("more room", other.readText(master, 20_000).length, 20_000)
    })
    f.equal("write", one.writeText(slave, text), 0)
    f.isTrue("the poll was woken for room that it can't use", wouldSleep)
    f.equal("poll after that", other.poll(toWrite(slave)), 0)
    f.isWhole(h)
    isInRust(f, h)
  },
  "nobody prints in the middle of what somebody else prints"(f) {
    const h = new Hand(false)
    const [one, two, looker] = [new Program(h), new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    byChild(h, looker)
    one.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    const other = (two.by = secondThread(h))
    const text = "a".repeat(PRINTS + 100)
    let after = ""
    const prints = (): unknown => two.writeText(slave, "b")
    onWaits(one, () => {
      endsInWait(f, "the other one", two, prints)
      after = looker.readText(master, 20_000)
      endsInWait(f, "the other one, once there is room,", two, prints)
    })
    f.equal("write", one.writeText(slave, text), 0)
    f.equal("its count", one.moved, text.length)
    f.equal("then the other one may", two.writeText(slave, "b"), 0)
    for (let more = " "; more !== "waits";) {
      looker.onPark = () => {
        throw new Asleep("it waits")
      }
      more = looker.readText(master, 20_000)
      after += more === "waits" ? "" : more
    }
    f.isTrue("the texts are mixed", after === `${text}b`)
    f.equal("what the first one leaves", left(h, h.task), NOTHING_LEFT)
    f.equal("what the other one leaves", left(h, other), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "settings that wait for output let a long write end first"(f) {
    const h = new Hand(false)
    const [one, two, looker] = [new Program(h), new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    byChild(h, looker)
    const other = (two.by = secondThread(h))
    one.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    const change = (): unknown => two.ioctl(slave, Ioctl.TCSETSF, settings())
    onWaits(one, () => {
      two.writeText(master, "in")
      endsInWait(f, "TCSETSF", two, change)
      f.equal("bytes for the looker", looker.readText(master, 20_000).length, 20_000)
      endsInWait(f, "TCSETSF once there is room", two, change)
    })
    f.equal("write", one.writeText(slave, "x".repeat(PRINTS + 100)), 0)
    f.equal("then the new settings come", change(), 0)
    f.equal("the input is gone", two.readText(slave), "waits")
    jumpOut(two.place.seat)
    f.equal("what the first one leaves", left(h, h.task), NOTHING_LEFT)
    f.equal("what the other one leaves", left(h, other), NOTHING_LEFT)
    f.isWhole(h)
    isInRust(f, h)
  },
  "settings that wait for output reach their own terminal while a key could end a program"(f) {
    for (const request of [Ioctl.TCSETSW, Ioctl.TCSETSF]) {
      const h = new Hand(false)
      const { by } = h.world
      const [one, two, writer, typist] = [0, 1, 2, 3].map(() => new Program(h)) as Four
      const [master, slave] = one.terminal(PtyFlag.NOCTTY)
      const [otherMaster, other] = one.terminal(PtyFlag.NOCTTY)
      byChild(h, writer)
      byChild(h, typist)
      endsAtOnce(f, h)
      const second = (two.by = secondThread(h))
      one.ioctl(slave, Ioctl.TCSETS, raw(1, 0, Lflag.ECHO))
      one.ioctl(other, Ioctl.TCSETS, raw(2, 0))
      f.equal("type on the other one", one.writeText(otherMaster, "keep this"), 0)
      const waits = onWaits(
        two,
        {
          unheard: () => {
            // The last key finds no room for a program to read it, so it waits for the next one who looks, and could send a signal.
            for (const keys of ["k".repeat(PIECE), "k".repeat(PIECE), "k".repeat(PIECE), "k"])
              f.equal("type keys", typist.writeText(master, keys), 0)
            f.equal("dup2", by.dup(h.task, other, slave, true, false), slave)
          },
        },
        () => jumpOut(writer.place.seat),
      )
      onWaits(writer, () => {
        const name = Ioctl[request]
        f.equal(name, two.ioctl(slave, request, raw(5, 0)), 0)
        f.equal(`waits of ${name}`, waits(), 2)
        f.equal("what the call leaves", left(h, second), NOTHING_LEFT)
      })
      writer.list([BUFFER, PRINTS + 100])
      f.equal("a long write waits once more", writer.write(slave), undefined)
      jumpOut(writer.place.seat)
      f.equal("the least count of the terminal", leastOf(one, master), 5)
      f.equal("that of the other one", leastOf(one, otherMaster), 2)
      f.equal("the input of the other one", one.readText(other), "keep this")
      f.isWhole(h)
    }
  },
  "settings that waited are those that the program asked for"(f) {
    const h = new Hand(false)
    const [one, writer, looker] = [new Program(h), new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    byChild(h, writer)
    byChild(h, looker)
    one.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    onWaits(writer, () => {
      const waits = onWaits(one, () => {
        // Until then the settings were where these bytes go.
        f.equal("bytes for the looker", looker.readText(master, 20_000).length, 20_000)
        jumpOut(writer.place.seat)
      })
      f.equal("TCSETSW", one.ioctl(slave, Ioctl.TCSETSW, raw(5, 7)), 0)
      f.equal("its waits", waits(), 1)
      throw new Asleep("its handler has jumped out")
    })
    writer.list([BUFFER, PRINTS + 100])
    f.equal("a long write", writer.write(slave), undefined)
    f.equal("the least count", leastOf(one, slave), 5)
    f.equal("the time limit", one.bytes[OUT + CC_BYTE + Cc.TIME], 7)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a fresh terminal call clears the wait left by an exception"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [, slave] = program.terminal(PtyFlag.NOCTTY)
    const list = () => h.world.kernel.proc(h.task.slot, P.WaitList)
    f.equal("the read breaks off in a wait", program.readText(slave), "waits")
    f.isTrue("the read left its wait", list() !== 0)
    // A short write doesn't need to keep a file or call let_go on return.
    f.equal("new write", program.writeText(slave, "x"), 0)
    f.equal("wait after the write", list(), 0)
    f.isWhole(h)
  },
  "an exception ends a long write, and others may print once the thread uses a terminal"(f) {
    const h = new Hand(false)
    const [one, two] = [new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    one.ioctl(slave, Ioctl.TCSETS, raw(0, 0))
    byChild(h, two)
    one.list([BUFFER, PRINTS + 100])
    f.equal("write", one.write(slave), undefined)
    f.isTrue("nobody prints", terminalWord(h.world.kernel, FIRST, Y.Writer) !== 0)
    // A short one, because a call that may take several steps clears up behind itself.
    f.equal("a read that finds nothing", one.readText(slave, 10), "")
    f.equal("bytes that are read", two.readText(master, 20_000).length, 20_000)
    f.equal("the other one", two.writeText(slave, "b"), 0)
    f.equal("what the call leaves", left(h, h.task), NOTHING_LEFT)
    f.isWhole(h)
  },
  "a read of more than one step in raw mode"(f) {
    const h = new Hand(false)
    const [one, two] = [new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    one.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    const typed = Array.from({ length: 12_000 }, (_, at) => String.fromCharCode(0x20 + (at % 90)))
    f.equal("type", two.writeText(master, typed.slice(0, 7000).join("")), 0)
    f.equal("type more", two.writeText(master, typed.slice(7000).join("")), 0)
    f.isTrue("other bytes are read", one.readText(slave, 16_000) === typed.join(""))
    f.equal("then there are no more", one.readText(slave), "waits")
    f.isWhole(h)
  },
  "a handler ends a long write, and others may print"(f) {
    const h = new Hand(false)
    const [one, two] = [new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    one.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    two.by = secondThread(h)
    const { kernel } = h.world
    const writer = (): number => terminalWord(kernel, FIRST, Y.Writer)
    const handled = handles(h, one, USR1, RAN, () =>
      f.equal("who prints while the handler runs", writer(), 0),
    )
    onWaits(one, () => {
      f.equal("who prints while it waits", writer(), h.task.slot + 1)
      h.world.signals.kill(h.task.pid, USR1)
    })
    one.list([BUFFER, PRINTS + 100])
    f.equal("write", one.write(slave), 0)
    f.equal("its count", one.moved, PRINTS)
    f.equal("handlers that ran", handled(), 1)
    f.equal("who prints afterwards", writer(), 0)
    two.readText(master, 100)
    f.equal("the other one", two.writeText(slave, "b"), 0)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a stop in the middle of a write lets others print"(f) {
    const h = new Hand(false)
    const [one, two] = [new Program(h), new Program(h)]
    const [master, slave] = one.terminal(PtyFlag.NOCTTY)
    const child = (one.by = childOf(h, h.task, WORKER))
    onWaits(one, () => {
      h.world.signals.kill(child.pid, Signal.STOP)
      two.readText(master, 20_000)
      f.equal("the other one", two.writeText(slave, "b"), 0)
      throw new Asleep("it is stopped")
    })
    one.list([BUFFER, PRINTS + 100])
    f.equal("write", one.write(slave), undefined)
    f.isWhole(h)
    isInRust(f, h)
  },
  "a read from the background stops the job, and goes on in the foreground"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { shell, slave, job, program } = jobInBackground(f, h)
    onWaits(program, () => {
      f.isTrue("the job is not stopped", kernel.isStopped(job.slot))
      f.equal("tcsetpgrp", shell.ioctl(slave, Ioctl.TIOCSPGRP, word(job.pid)), 0)
      h.world.signals.kill(job.pid, Signal.CONT)
    })
    f.equal("read", program.readText(slave), "for the job\n")
    f.isWhole(h)
    isInRust(f, h)
  },
  "a handler for SIGCONT runs before a read that was stopped looks again"(f) {
    for (const restarts of [false, true]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const { shell, slave, job, program } = jobInBackground(f, h)
      const handled = handles(h, program, Signal.CONT, restarts ? RAN_AND_RESTARTS : RAN)
      onWaits(program, () => {
        f.isTrue("the job is not stopped", kernel.isStopped(job.slot))
        f.equal("tcsetpgrp", shell.ioctl(slave, Ioctl.TIOCSPGRP, word(job.pid)), 0)
        h.world.signals.kill(job.pid, Signal.CONT)
      })
      if (!restarts) f.equal("read", program.readText(slave), `errno ${Errno.INTR}`)
      f.equal("the next read", program.readText(slave), "for the job\n")
      f.equal("handlers that ran", handled(), 1)
      f.isWhole(h)
      isInRust(f, h)
    }
  },
  "a terminal opens by each of its names, and is the one of a session only when it may be"(f) {
    const h = new Hand(false)
    const { kernel, root } = h.world
    root.device(NEW, PTMX)
    root.device(SIDE, PTY_MAJOR + FIRST)
    root.device(NO_SIDE, PTY_MAJOR + FIRST + 1)
    const program = new Program(h)
    program.by = childOf(h, h.task, WORKER)
    h.world.by.beginSession(program.by)
    const { BOTH } = Rights
    const open = (path: string, flags = 0): number | undefined => program.open(path, BOTH, 0, flags)
    f.equal("its own terminal, when it has none", open("/dev/tty"), ENXIO)
    f.equal("a new one", open(NEW), 0)
    const master = program.opened!
    f.equal("its other side, before it may be opened", open(SIDE), Errno.IO)
    f.equal("unlock it", program.ioctl(master, Ioctl.TIOCSPTLCK, word(0)), 0)
    f.equal("a side of no terminal", open(NO_SIDE), Errno.NOENT)
    f.equal("a new file with that name", open(SIDE, Open.CREAT | Open.EXCL), Errno.EXIST)
    f.equal("the other side for whoever wants no terminal", open(SIDE, Open.NOCTTY), 0)
    f.equal("its own terminal after that", open("/dev/tty"), ENXIO)
    f.equal("the other side", open(SIDE, Open.CREAT | Open.TRUNC), 0)
    f.equal("its own terminal now", open("/dev/tty", Open.CLOEXEC), 0)
    const own = program.opened!
    f.equal("print there", program.writeText(own, "hello"), 0)
    f.equal("what the master reads", program.readText(master), "hello")
    const isKept = (kernel.proc(program.by.slot, P.Fds + own) & FD_CLOEXEC) === 0
    f.equal("whether it stays after exec", isKept, false)
    f.isWhole(h)
    isInRust(f, h, "path_open_mode")
    f.equal("a mere name of it", open(SIDE, Open.PATH), 0)
    f.equal("print to a name", program.writeText(program.opened!, "hello"), Errno.BADF)
    f.isWhole(h)
  },
  "the leader of a session closes the last master of its own terminal and ends"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const child = childOf(h, h.task, WORKER)
    const program = new Program(h)
    program.by = child
    h.world.by.beginSession(child)
    program.terminal()
    const grandchild = childOf(h, child, WORKER)
    h.world.by.setGroup(child, grandchild.pid, grandchild.pid)
    // It has the terminal too, but not the master.
    h.world.by.close(grandchild, 0)
    endProcess(kernel, child.slot, 0)
    f.isWhole(h)
    f.equal("the terminals that are left", isOpen(kernel, FIRST), true)
    endProcess(kernel, grandchild.slot, 0)
    f.equal("the terminals that are left at last", isOpen(kernel, FIRST), false)
    f.isWhole(h)
  },
  "the leader of a session ends, and the job that is stopped in the foreground hears of it once it goes on"(
    f,
  ) {
    const h = new Hand(false)
    const { kernel } = h.world
    const leader = childOf(h, h.task, WORKER)
    const shell = new Program(h)
    shell.by = leader
    h.world.by.beginSession(leader)
    const [, slave] = shell.terminal()
    // The parent of the job stays in the session, so nothing else lets the job go on.
    const parent = childOf(h, leader, WORKER)
    const job = childOf(h, parent, WORKER)
    for (const task of [parent, job]) h.world.by.setGroup(task, task.pid, task.pid)
    f.equal("tcsetpgrp", shell.ioctl(slave, Ioctl.TIOCSPGRP, word(job.pid)), 0)
    kill(h, job.pid, Signal.STOP)
    endProcess(kernel, leader.slot, 0)
    f.isTrue("the job goes on", kernel.isStopped(job.slot))
    f.equal("what ends it while it is stopped", kernel.proc(job.slot, P.Kill), 0)
    kill(h, job.pid, Signal.CONT)
    f.equal("what ends it then", kernel.proc(job.slot, P.Kill), Signal.HUP)
    f.isWhole(h)
  },
  "a hang-up ends a leader with the last use of a deleted file"(f) {
    const h = new Hand(false)
    const { kernel, seat } = h.world
    const [program, shell] = [new Program(h), new Program(h)]
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    const leader = childOf(h, h.task, WORKER)
    shell.by = leader
    h.world.by.beginSession(leader)
    f.equal("TIOCSCTTY", shell.ioctl(slave, Ioctl.TIOCSCTTY, 0), 0)
    shell.close(master)
    const { task } = h
    seat.proc = leader
    f.isTrue("it has a file", h.open("/open/a") >= 0)
    seat.proc = task
    h.unlink("/open/a")
    // Its first thread has left and nobody begins the other one, so a signal ends it at once.
    thread(h, leader, false)
    endProcess(kernel, leader.slot, THREAD_OVER)
    f.equal("close", program.close(master), 0)
    f.equal("the leader", kernel.proc(leader.slot, P.State), ProcState.Zombie)
    f.isWhole(h)
  },
  async "a program that a hang-up has ended gets no answer from its next call"(f) {
    const calls: Readonly<Record<string, (program: Program, fd: number) => Promise<number>>> = {
      read: (program, fd) => program.promised("fd_read", fd),
      write: (program, fd) => program.promised("fd_write", fd),
      ioctl: (program, fd) => program.promisedIoctl(fd, Ioctl.TCGETS),
    }
    for (const [name, call] of Object.entries(calls)) {
      const h = new Hand(false)
      const [shell, starter] = [new Program(h), new Program(h)]
      const program = new Program(h, 4, undefined, true)
      const [master, slave] = shell.terminal(PtyFlag.NOCTTY)
      const leader = byChild(h, starter)
      program.by = leader
      h.world.by.beginSession(leader)
      f.equal("TIOCSCTTY", starter.ioctl(slave, Ioctl.TIOCSCTTY, 0), 0)
      starter.close(master)
      f.equal("type", shell.writeText(master, "ab\r"), 0)
      program.list([BUFFER, 1])
      f.equal(`${name} before that`, await answerOf(call(program, slave)), 0)
      f.equal("close", shell.close(master), 0)
      f.equal(name, await answerOf(call(program, slave)), "it leaves")
      f.isWhole(h)
      isInRust(f, h)
    }
  },
  "a poll hears of a terminal"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    const both = [toRead(slave), toWrite(slave), toRead(master), toWrite(master)]
    const asks = (what: string, want: string): void => {
      f.equal(what, program.poll(...both), 0)
      f.equal(`${what}, the answers`, program.heard, want)
    }
    asks("a new terminal", "2 out, 4 out")
    program.writeText(master, "half")
    asks("half a line, and its echo", "2 out, 3 in, 4 out")
    program.writeText(master, "\r")
    asks("a line", "1 in, 2 out, 3 in, 4 out")
    program.list([BUFFER, PRINTS - 10])
    program.ioctl(slave, Ioctl.TCSETS, raw(1, 0))
    program.write(slave)
    program.close(slave)
    f.equal("the master once the other side has gone", program.poll(toRead(master)), 0)
    f.equal("its answer", program.heard, "1 in+hup")
    f.isWhole(h)
    isInRust(f, h)
  },
  "a poll finds the end of the input where nobody ever types, and the page gets what was printed"(
    f,
  ) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    f.equal("the terminal", makeTerminal(kernel, true), FIRST)
    const side = openSide(kernel, h.task.slot, FIRST, false)
    f.equal("poll", program.poll(toRead(side), toWrite(side)), 0)
    f.equal("the answers", program.heard, "1 in, 2 out")
    f.equal("read", program.readText(side), "")
    f.equal("print", program.writeText(side, "last\n"), 0)
    f.equal("read again", program.readText(side), "")
    f.equal("the output", pageMeanwhile(h).drain(), "last\n")
    f.equal("print after the end", program.writeText(side, "x"), Errno.IO)
    f.isWhole(h)
    isInRust(f, h)
  },
  "the last output comes once when a note about its terminal arrives while another Worker has the lock"(
    f,
  ) {
    const { h, program, reader, fd, page, whileLocked } = printedAndRead(f)
    let seen = ""
    const waits = onWaits(reader, () => {
      whileLocked(() => {
        f.equal("keys", page.type("keys"), 4)
        seen = page.look(100)
      })
      f.isTrue("the terminal is over too soon", isHeld(h))
    })
    f.equal("read", reader.readText(fd), "keys")
    f.equal("waits", waits(), 1)
    f.equal("the same keys again", reader.readText(fd), "waits")
    f.equal("what came first", seen, LAST.slice(0, 100))
    f.equal("the rest", page.drain(), LAST.slice(100))
    f.equal("what comes after it", page.look(OUT_RING), "")
    f.equal("read after the end", reader.readText(fd), "")
    f.equal("print after the end", program.writeText(fd, "x"), Errno.IO)
    f.isWhole(h)
    isInRust(f, h)
  },
  "the page's end waits for the lock, and the keys and the output before it are not lost"(f) {
    const { h, program, reader, fd, page, whileLocked } = printedAndRead(f)
    let seen = ""
    const waits = onWaits(reader, () => {
      whileLocked(() => {
        f.equal("keys", page.type("keys"), 4)
        page.terminals.askEnd(FIRST)
        f.isTrue("the terminal is over before anybody may change it", isHeld(h))
        seen = page.look(100)
      })
      f.isTrue("the terminal is not over", !isHeld(h))
    })
    f.equal("read", reader.readText(fd), "keys")
    f.equal("waits", waits(), 1)
    f.equal("read after the end", reader.readText(fd), "")
    f.equal("print after the end", program.writeText(fd, "x"), Errno.IO)
    f.equal("all of the output", seen + page.look(OUT_RING), LAST)
    f.equal("what comes after it", page.look(OUT_RING), "")
    f.isWhole(h)
    isInRust(f, h)
  },
  "a poll for room in line mode wants it for the end of a line"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    const asks = (what: string, want: string): void => {
      f.equal(what, program.poll(toWrite(slave), toWrite(master)), 0)
      f.equal(`${what}, the answers`, program.heard, want)
    }
    f.equal("print", program.writeText(slave, "x".repeat(PRINTS - 1)), 0)
    asks("room for one byte", "2 out")
    f.equal("one byte", program.readText(master, 1), "x")
    asks("room for two", "1 out, 2 out")
    f.isWhole(h)
    isInRust(f, h)
  },
  "new settings throw away what was typed, but not its Ctrl-C"(f) {
    for (const request of [Ioctl.TCSETSF, Ioctl.TCFLSH]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const program = new Program(h)
      h.world.by.expectSessionLeader(h.task)
      const fd = pageTerminal(h, true)
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
      // The page types without the lock, so nobody has looked at these keys when the call begins.
      const keys = new TextEncoder().encode("lost\x03kept?")
      typesUnseen(kernel, FIRST, keys)
      const arg = request === Ioctl.TCSETSF ? settings() : Flush.INPUT
      f.equal("ioctl", program.ioctl(fd, request, arg), 0)
      f.equal("the signal", h.world.signals.claimSignal(h.task.slot), Signal.INT)
      program.ioctl(fd, Ioctl.TCSETS, raw(0, 0))
      f.equal("what is left of the input", program.readText(fd), "")
      f.isWhole(h)
      isInRust(f, h)
    }
  },
  "a page that pastes more than there is room for hears of room"(f) {
    for (const takesInput of [
      (program: Program, fd: number): unknown => program.read(fd),
      (program: Program, fd: number): unknown => program.ioctl(fd, Ioctl.TCFLSH, Flush.INPUT),
    ]) {
      const h = new Hand(false)
      const { kernel } = h.world
      const { words } = kernel
      const program = new Program(h)
      const page = pageSide(kernel)
      const fd = pageTerminal(h, false)
      program.ioctl(fd, Ioctl.TCSETS, raw(1, 0))
      const keys = new Uint8Array(KEY_RING).fill(0x61)
      pasteAll(page, keys)
      words[G.Screens] = 0
      const wakes = words[G.ScreenWake]!
      program.list([BUFFER, KEY_RING])
      f.equal("the call", takesInput(program, fd), 0)
      f.equal("the terminal that the page looks at", words[G.Screens], 1 << FIRST)
      f.equal("wakes of the page", words[G.ScreenWake]! - wakes, 1)
      f.equal("whether it can paste more", page.type(FIRST, keys) > 0, true)
      f.isWhole(h)
      isInRust(f, h)
    }
  },
  "a page hears of room whose maker was lost before saying so"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { words } = kernel
    const program = new Program(h)
    const page = pageSide(kernel)
    const fd = pageTerminal(h, false)
    program.ioctl(fd, Ioctl.TCSETS, raw(1, 0))
    const keys = new Uint8Array(KEY_RING).fill(0x61)
    pasteAll(page, keys)
    const taken = TERMINAL_BASE + FIRST * T.WORDS + T.Rules + L.Taken
    const before = words[taken]!
    program.list([BUFFER, KEY_RING])
    f.equal("the read", program.read(fd), 0)
    f.isTrue("the read takes no keys", words[taken] !== before)
    words[taken] = before
    words[G.Screens] = 0
    const wakes = words[G.ScreenWake]!
    f.equal("what the page can type before anybody has looked", page.type(FIRST, keys), 0)
    leaveNote(kernel, FIRST)
    page.serveNotes()
    f.equal("the terminal that the page looks at", words[G.Screens], 1 << FIRST)
    f.equal("wakes of the page", words[G.ScreenWake]! - wakes, 1)
    f.isTrue("the page can't type on", page.type(FIRST, keys) > 0)
    f.isWhole(h)
    isInRust(f, h)
  },
  "the page makes room while somebody waits to print"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    const page = pageSide(kernel)
    const fd = pageTerminal(h, false)
    program.ioctl(fd, Ioctl.TCSETS, raw(1, 0))
    program.list([BUFFER, OUT_RING + 100])
    const wake = (): number => kernel.proc(h.task.slot, P.Wake)
    const waits = onWaits(program, () => {
      f.equal("its wake word while nobody looks", wake(), kernel.parkedAt)
      f.equal("what the page sees", page.look(FIRST, new Uint8Array(OUT_RING)), OUT_RING)
      f.isTrue("nobody wakes it for the room", wake() !== kernel.parkedAt)
    })
    f.equal("write", program.write(fd), 0)
    f.equal("waits", waits(), 1)
    f.equal("the page types", page.type(FIRST, new TextEncoder().encode("key")), 3)
    f.equal("read", program.readText(fd), "key")
    f.isWhole(h)
    isInRust(f, h)
  },
  "keys whose echo finds no room come once the page has looked"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const page = pageSide(h.world.kernel)
    const fd = pageTerminal(h, false)
    program.list([BUFFER, OUT_RING])
    f.equal("write", program.write(fd), 0)
    f.equal("the page types", page.type(FIRST, new TextEncoder().encode("line\r")), 5)
    f.equal("a poll before the page has looked", program.poll(toRead(fd)), undefined)
    f.equal("what the page sees", page.look(FIRST, new Uint8Array(OUT_RING)), OUT_RING)
    f.equal("the poll", program.poll(toRead(fd)), 0)
    f.equal("read", program.readText(fd), "line\n")
    f.isWhole(h)
    isInRust(f, h)
  },
  "a Ctrl-C of the page comes through behind keys whose echo finds no room, and throws them away"(
    f,
  ) {
    const h = new Hand(false)
    const program = new Program(h)
    h.world.by.expectSessionLeader(h.task)
    const page = pageSide(h.world.kernel)
    const fd = pageTerminal(h, true)
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    program.list([BUFFER, OUT_RING])
    f.equal("write", program.write(fd), 0)
    f.equal("the page types", page.type(FIRST, new TextEncoder().encode("lost\x03kept\r")), 10)
    f.equal("the signal", h.world.signals.claimSignal(h.task.slot), Signal.INT)
    f.equal("read", program.readText(fd), "kept\n")
    f.isWhole(h)
    isInRust(f, h)
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
