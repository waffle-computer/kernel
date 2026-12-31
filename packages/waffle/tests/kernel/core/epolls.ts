/**
 * What `epoll` watches and tells, and what ends its wait.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/epolls.ts [CASE...]`.
 */
import { endProcess, setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { abandonCall } from "../../../../../lab/combined/core/stops.ts"
import { Message, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { ChildCode, Clock, FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import {
  FD_CLOEXEC,
  FILE_BASE,
  FileKind,
  Errno,
  F,
  G,
  P,
  Signal,
} from "../../../kernel/tables/layout.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { Flag, Ctl, EpollBit } from "../../../kernel/tables/events.ts"
import * as rows from "../../../kernel/tables/rows.ts"
import { Ioctl, Lflag, PtyFlag } from "../../../kernel/tables/termios.ts"
import { Domain, NetErrno, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { newWorker, OTHER, stopClock, WORKER } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { EDGE, EventProgram, inMs, ONCE, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases, sleepsAfter } from "./findings.ts"
import { reachesOthersBy, settle } from "./gateways.ts"
import { makeTerminal, openSide, typesUnseen } from "./page-terminals.ts"
import { toRead, toWrite } from "./polling.ts"
import { ANSWERS, Asleep, BUFFER } from "./program.ts"
import { kill, openAs, Rights } from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { inet, unix } from "./socket-steps.ts"
import { onWakes, Talker } from "./talker.ts"
import { chooseCore } from "./version.ts"
import { raw } from "./with-terminals.ts"
import { auditEpolls } from "../audit/epolls.ts"

const PIPE_BYTES = 65536
const PORT = 5000
/** On another computer. */
const FAR = inet(PORT, [10, 0, 0, 1])
/** Of the watches of one socket so many move in a change. */
const MOST_MOVED = 256
const NO_SUCH_FD = 40
/** A write to a terminal has more steps than this. */
const FEWEST_STEPS = 10
const [SHORT_MS, LONG_MS] = [20, 100_000]
const RAN_AND_RESTARTS = 1 | 2
const LONG_LINE = `${"x".repeat(600)}\n`
const ROOM_ON_TERMINAL = "room on a terminal is told once for each change"
const LOST_NOTE = "a terminal key survives a Worker lost while serving the input note"
const LOST_LINE =
  "a long line survives a Worker lost while serving the note of a program's terminal"
const CUT_PRINT = "output is told of when its write is cut off and the Worker goes on"
const BROADCAST = "a signalfd gets one edge per pending signal from a broadcast or a child"
const CALLS = ["epoll_create1", "epoll_ctl", "epoll_pwait"] as const

function programOf(): readonly [h: Hand, program: EventProgram] {
  const h = new Hand(false)
  return [h, new EventProgram(h)]
}
function isGood(f: Findings, h: Hand): void {
  f.isWhole(h)
  f.equal("the rows of epoll", auditEpolls(h.world.kernel).join("; "), "")
  isInRust(f, h, ...CALLS, "fd_close")
}
/** Cuts a write to a terminal off at this step, as a full stack does. False when it is over before that. */
function printsUntil(f: Findings, step: number): boolean {
  const [h, program] = programOf()
  const { world } = h
  const [master, slave] = program.terminal(PtyFlag.NOCTTY)
  const epoll = program.epoll()!
  program.watch(epoll, master, Ready.In | EDGE)
  tells(f, program, epoll, "nothing printed yet", "")
  let left = Infinity
  let isCut = false
  const { kernel, at, tasks } = world
  const doomed = newWorker(kernel.memory, at, WORKER, tasks, () => {
    if (isCut || left-- > 0) return
    isCut = true
    throw new RangeError("Maximum call stack size exceeded.")
  })
  doomed.seat.proc = h.task
  const writer = new EventProgram(h.with(doomed))
  left = step
  try {
    writer.writeText(slave, "last!")
  } catch (error) {
    if (!isCut) throw error
  }
  if (!isCut) return false
  abandonCall(doomed)
  h.with(world)
  f.equal(`epoll_wait after step ${step}`, program.wait(epoll, 0), 0)
  const { told } = program
  const isPrinted = program.readText(master) === "last!"
  f.equal(`the events after step ${step}`, told, isPrinted ? `${master} in` : "")
  return true
}
/** What an `epoll` tells now. */
function tells(
  f: Findings,
  program: EventProgram,
  epoll: number,
  what: string,
  want: string,
): void {
  f.equal(what, program.wait(epoll, 0), 0)
  f.equal(`${what}: the events`, program.told, want)
}
function writes(f: Findings, program: EventProgram, fd: number, bytes = 100): void {
  program.list([BUFFER, bytes])
  f.equal(`write to ${fd}`, program.write(fd), 0)
}
function reads(f: Findings, program: EventProgram, fd: number, bytes = PIPE_BYTES): void {
  program.list([BUFFER, bytes])
  f.equal(`read of ${fd}`, program.read(fd), 0)
}
/** That this wait sleeps, and after how many milliseconds it would look again. */
function sleeps(
  f: Findings,
  h: Hand,
  program: EventProgram,
  epoll: number,
  ms: number,
  wanted: number,
): void {
  let sleeps = 0
  program.onPark = () => {
    sleeps = h.task.deadline - performance.now()
    throw new Asleep("it waits")
  }
  f.equal("a wait that sleeps", program.wait(epoll, ms), undefined)
  const isSo =
    wanted === Infinity ? sleeps === wanted : sleeps > wanted - 10_000 && sleeps <= wanted
  f.isTrue(`it looks again in ${sleeps} ms instead of ${wanted}`, isSo)
}
/** The way to other computers: another thread accepts what connects there, and says what became of it. Answers its end. */
function gatewayOf(f: Findings, h: Hand): readonly [Talker, (errno: number) => number] {
  const { kernel } = h.world
  const { slot } = h.task
  const gate = new Talker(f, h, secondThread(h))
  const listener = gate.socket()
  reachesOthersBy(kernel, slot, listener)
  return [
    gate,
    (errno) => {
      f.equal("accept of the gateway", gate.accept(listener), 0)
      const end = gate.told
      f.equal("settle", settle(kernel, slot, end, errno), 0)
      return end
    },
  ]
}
/** How somebody waits until an epoll has something to tell. The last one waits for an epoll around it. */
type Waits = (program: EventProgram, epoll: number, outer: number) => number | undefined
const WAITS: Readonly<Record<string, Waits>> = {
  "a wait": (program, epoll) => program.wait(epoll, -1),
  "a poll of the epoll": (program, epoll) => program.poll(toRead(epoll)),
  "a wait for an epoll around it": (program, _, outer) => program.wait(outer, -1),
}
/** The timer isn't due yet when this begins, and whoever waits already has to hear of it when it is. */
function hearsOfTimers(waits: Waits): Case {
  return (f) => {
    const [h, program] = programOf()
    const other = new EventProgram(h)
    other.by = secondThread(h)
    const [epoll, outer, inner] = [program.epoll()!, program.epoll()!, program.epoll()!]
    const timer = program.timerfd(Clock.MONOTONIC)!
    f.equal("an epoll in another", program.watch(outer, epoll), 0)
    let told = timer
    const rings = (ms: number): number | undefined => program.setTime(timer, inMs(ms))
    const hears = (what: string, act: () => number | undefined): void => {
      sleepsAfter(other, () => f.equal(what, act(), 0))
      f.equal(`${what}: the wait of another thread`, waits(other, epoll, outer), 0)
      f.equal(`${what}: how many it hears of`, other.moved, 1)
      tells(f, program, epoll, `${what}: the epoll`, `${told} in`)
    }
    hears("a new watch", () => {
      rings(SHORT_MS)
      return program.watch(epoll, timer)
    })
    rings(0)
    hears("a timer that is set", () => rings(SHORT_MS))
    rings(LONG_MS)
    hears("a timer that is set to an earlier time", () => rings(SHORT_MS))
    rings(0)
    program.control(epoll, Ctl.MOD, timer, 0)
    hears("a changed watch", () => {
      rings(SHORT_MS)
      return program.control(epoll, Ctl.MOD, timer)
    })
    program.control(epoll, Ctl.MOD, timer, Ready.In | ONCE)
    tells(f, program, epoll, "once", `${timer} in`)
    rings(0)
    hears("a watch that had told once", () => {
      rings(SHORT_MS)
      return program.control(epoll, Ctl.MOD, timer)
    })
    f.equal("no more", program.control(epoll, Ctl.DEL, timer), 0)
    f.equal("in another one", program.watch(inner, timer), 0)
    told = inner
    hears("an epoll with a timer", () => {
      rings(SHORT_MS)
      return program.watch(epoll, inner)
    })
    isGood(f, h)
  }
}
const ofTimers: Readonly<Record<string, Case>> = Object.fromEntries(
  Object.entries(WAITS).map(([who, waits]) => [
    `${who} hears of a timer that comes due later`,
    hearsOfTimers(waits),
  ]),
)

const cases: Readonly<Record<string, Case>> = {
  ...ofTimers,
  "what cannot be watched"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    program.pipe()
    const [read, write] = [1, 2]
    const file = h.open("/etc/passwd")
    const directory = h.open("/etc")
    const device = h.open("/dev/null")
    f.equal("an unknown flag", program.epoll(Flag.NONBLOCK), -Errno.INVAL)
    f.equal("an epoll that is not open", program.watch(NO_SUCH_FD, read), -Errno.BADF)
    f.equal("a file that is not open", program.watch(epoll, NO_SUCH_FD), -Errno.BADF)
    f.equal("a pipe is no epoll", program.watch(read, write), -Errno.INVAL)
    f.equal("it cannot watch itself", program.watch(epoll, epoll), -Errno.INVAL)
    for (const fd of [file, directory, device])
      f.equal(`descriptor ${fd} is always ready`, program.watch(epoll, fd), -Errno.PERM)
    f.equal("change what it doesn't watch", program.control(epoll, Ctl.MOD, read), -Errno.NOENT)
    f.equal("end what it doesn't watch", program.control(epoll, Ctl.DEL, read), -Errno.NOENT)
    f.equal("watch", program.watch(epoll, read), 0)
    f.equal("watch it again", program.watch(epoll, read), -Errno.EXIST)
    f.equal("an unknown change", program.control(epoll, 4 as Ctl, read), -Errno.INVAL)
    f.equal("a copy of the descriptor is another one", program.dup(read, 9), 9)
    f.equal("watch the copy", program.watch(epoll, 9), 0)
    f.equal("a wait for nothing", program.wait(epoll, 0, 0), -Errno.INVAL)
    f.equal("a wait with what is no epoll", program.wait(read, 0), -Errno.INVAL)
    f.equal("a wait with nothing", program.wait(NO_SUCH_FD, 0), -Errno.BADF)
    const { kernel } = h.world
    const closing = program.epoll(Flag.CLOEXEC)!
    f.isTrue("exec closes it", (kernel.proc(0, P.Fds + closing) & FD_CLOEXEC) !== 0)
    f.isTrue("exec keeps it", (kernel.proc(0, P.Fds + epoll) & FD_CLOEXEC) === 0)
    f.isWhole(h)
  },
  "what Linux refuses first"(f) {
    const [h, program] = programOf()
    const [epoll, inner] = [program.epoll()!, program.epoll()!]
    program.pipe()
    const [read, write] = [2, 3]
    const file = h.open("/etc/passwd")
    const only = EpollBit.EXCLUSIVE
    const refuses = (what: string, answer: number | undefined, errno: Errno): void =>
      f.equal(what, answer, -errno)
    refuses("a file in what is no epoll", program.watch(read, file), Errno.PERM)
    refuses("once for only one", program.watch(epoll, read, Ready.In | only | ONCE), Errno.INVAL)
    refuses("half an end", program.watch(epoll, read, Ready.In | only | Ready.End), Errno.INVAL)
    refuses("only one of an epoll", program.watch(epoll, inner, Ready.In | only), Errno.INVAL)
    refuses("a change", program.control(epoll, Ctl.MOD, read, Ready.In | only), Errno.INVAL)
    const all = Ready.In | Ready.Out | Ready.Err | Ready.Hup | EpollBit.WAKEUP | EDGE | only
    f.equal("all that goes together", program.watch(epoll, read, all), 0)
    refuses("twice", program.watch(epoll, read, all), Errno.EXIST)
    refuses("a change afterwards", program.control(epoll, Ctl.MOD, read, Ready.In), Errno.INVAL)
    writes(f, program, write)
    tells(f, program, epoll, "it is told", "2 in")
    f.equal("no more", program.control(epoll, Ctl.DEL, read), 0)
    f.equal("then in another way", program.watch(epoll, read, Ready.In | ONCE), 0)
    tells(f, program, epoll, "once", "2 in")
    isGood(f, h)
  },
  "what is neither read nor written"(f) {
    const [h, program] = programOf()
    const files = [program.epoll()!, program.timerfd(Clock.MONOTONIC)!]
    files.push(program.signalfd(-1, setOf(Signal.INT))!)
    for (const fd of files) {
      program.list([BUFFER, 128])
      f.equal(`write to ${fd}`, program.write(fd), Errno.INVAL)
    }
    f.equal("read of an epoll", program.read(files[0]!), Errno.INVAL)
    f.isWhole(h)
    isInRust(f, h, "fd_read", "fd_write")
  },
  "errors and the end are told in any case"(f) {
    const [h, program] = programOf()
    const [epoll, once] = [program.epoll()!, program.epoll()!]
    for (let i = 0; i < 2; i++) program.pipe()
    const [read, write, readToo, writeToo] = [2, 3, 4, 5]
    f.equal("of a reader", program.watch(epoll, read, 0), 0)
    f.equal("of a writer", program.watch(epoll, writeToo, 0), 0)
    f.equal("once", program.watch(once, read, ONCE), 0)
    writes(f, program, write)
    tells(f, program, epoll, "nobody asked for bytes", "")
    program.close(write)
    tells(f, program, epoll, "no writer is left", "2 hup")
    program.close(readToo)
    tells(f, program, epoll, "and no reader", "2 hup, 5 err")
    tells(f, program, once, "once", "2 hup")
    tells(f, program, once, "and never again", "")
    isGood(f, h)
  },
  "each time, for every change, and once"(f) {
    const [h, program] = programOf()
    program.pipe()
    const [always, changes, once] = [program.epoll()!, program.epoll()!, program.epoll()!]
    program.watch(always, 0)
    program.watch(changes, 0, Ready.In | EDGE)
    program.watch(once, 0, Ready.In | ONCE)
    for (const epoll of [always, changes, once]) tells(f, program, epoll, "nothing yet", "")
    writes(f, program, 1)
    for (const epoll of [always, changes, once]) tells(f, program, epoll, "news", "0 in")
    tells(f, program, always, "it is still so", "0 in")
    tells(f, program, changes, "no change since", "")
    tells(f, program, once, "it has told it", "")
    writes(f, program, 1)
    tells(f, program, changes, "one more change", "0 in")
    tells(f, program, once, "once is once", "")
    f.equal("set it again", program.control(once, Ctl.MOD, 0, Ready.In | ONCE), 0)
    tells(f, program, once, "it tells once more", "0 in")
    reads(f, program, 0)
    for (const epoll of [always, changes, once]) tells(f, program, epoll, "it is over", "")
    isGood(f, h)
  },
  "what an epoll is told to say"(f) {
    const [h, program] = programOf()
    program.pipe()
    const epoll = program.epoll()!
    const large = 0xfedc_ba98_7654_3210n
    program.control(epoll, Ctl.ADD, 1, Ready.Out, large)
    tells(f, program, epoll, "a number of 64 bits", `${large} out`)
    program.control(epoll, Ctl.MOD, 1, Ready.Out | Ready.In, 5n)
    tells(f, program, epoll, "another one", "5 out")
    f.equal("nothing beside the bits", program.view.getUint32(ANSWERS + 4, true), 0)
    f.equal("nothing behind the last", program.bytes[ANSWERS + 16], 0x7e)
    program.close(0)
    tells(f, program, epoll, "nobody reads", "5 out+err")
    program.control(epoll, Ctl.MOD, 1, 0, 6n)
    f.equal("end", program.control(epoll, Ctl.DEL, 1), 0)
    tells(f, program, epoll, "nothing any more", "")
    f.equal("end it again", program.control(epoll, Ctl.DEL, 1), -Errno.NOENT)
    isGood(f, h)
  },
  "many at once, the oldest first"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    const events = [1, 2, 3, 4, 5].map(() => program.eventfd(0)!)
    for (const fd of events) program.watch(epoll, fd)
    for (const fd of events.toReversed()) program.add(fd, 1n)
    f.equal("two of them", program.wait(epoll, 0, 2), 0)
    f.equal("the oldest", program.told, "5 in, 4 in")
    // What is told comes behind the others.
    f.equal("the next two", program.wait(epoll, 0, 2), 0)
    f.equal("the ones after them", program.told, "3 in, 2 in")
    tells(f, program, epoll, "all", "1 in, 5 in, 4 in, 3 in, 2 in")
    program.take(3)
    tells(f, program, epoll, "without one", "1 in, 5 in, 4 in, 2 in")
    program.close(5)
    tells(f, program, epoll, "one is closed", "1 in, 4 in, 2 in")
    f.equal("many places", program.wait(epoll, 0, 1024), 0)
    f.equal("no more than there are", program.told, "1 in, 4 in, 2 in")
    isGood(f, h)
  },
  "both sides of an eventfd"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    const fd = program.eventfd(0)!
    program.watch(epoll, fd, Ready.In | Ready.Out | EDGE)
    tells(f, program, epoll, "room", "1 out")
    tells(f, program, epoll, "no change", "")
    program.add(fd, 1n)
    tells(f, program, epoll, "a number", "1 in+out")
    program.take(fd)
    tells(f, program, epoll, "room again", "1 out")
    program.control(epoll, Ctl.MOD, fd, Ready.Out | EDGE)
    tells(f, program, epoll, "a change of what it asks", "1 out")
    program.add(fd, 1n)
    tells(f, program, epoll, "it has not asked for that", "")
    program.control(epoll, Ctl.DEL, fd)
    program.take(fd)
    tells(f, program, epoll, "nothing", "")
    isGood(f, h)
  },
  async [ROOM_ON_TERMINAL](f) {
    const [h, program] = programOf()
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    f.equal("no lines and no echo", program.ioctl(slave, Ioctl.TCSETS, raw(1, 0)), 0)
    const both = program.epoll()!
    const room = program.epoll()!
    program.watch(both, slave, Ready.In | Ready.Out | EDGE)
    program.watch(room, slave, Ready.Out | EDGE)
    const tellsOnce = (what: string, events: string, ofRoom = `${slave} out`): void => {
      tells(f, program, both, what, `${slave} ${events}`)
      tells(f, program, room, `${what}, for whoever wants room`, ofRoom)
      for (const epoll of [both, room]) tells(f, program, epoll, `${what}, no change`, "")
    }
    tellsOnce("room", "out")
    program.writeText(slave, "y")
    tellsOnce("output", "out")
    reads(f, program, master, 1)
    tellsOnce("it was taken", "out")
    program.writeText(master, "x")
    tellsOnce("a key", "in+out")
    await h.world.kernel.recover(OTHER)
    for (const epoll of [both, room]) tells(f, program, epoll, "an unrelated Worker ends", "")
    program.writeText(master, "z")
    tellsOnce("another key before the first was read", "in+out")
    program.close(master)
    tellsOnce("nobody looks any more", "in+out+err+hup", `${slave} out+err+hup`)
    isGood(f, h)
  },
  async [LOST_NOTE](f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const terminal = makeTerminal(kernel)
    const slave = openSide(kernel, h.task.slot, terminal, false)
    const epoll = program.epoll()!
    f.equal("no lines and no echo", program.ioctl(slave, Ioctl.TCSETS, raw(1, 0)), 0)
    program.watch(epoll, slave, Ready.In | EDGE)
    tells(f, program, epoll, "no key yet", "")
    h.other.kernel.mutex.take()
    typesUnseen(kernel, terminal, Uint8Array.of(65))
    // The lost Worker took the batch under the lock and never processed the key.
    f.equal("a note for this terminal", Atomics.exchange(kernel.words, G.Notes, 0), 1 << terminal)
    const { heldLock } = await kernel.recover(OTHER)
    f.isTrue("the Worker held the lock", heldLock)
    tells(f, program, epoll, "the pending key", `${slave} in`)
    reads(f, program, slave, 1)
    isGood(f, h)
  },
  async [LOST_LINE](f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const [master, slave] = program.terminal(PtyFlag.NOCTTY)
    f.equal("lines and no echo", program.ioctl(slave, Ioctl.TCSETS, raw(1, 0, Lflag.ICANON)), 0)
    const epoll = program.epoll()!
    program.watch(epoll, slave, Ready.In | EDGE)
    tells(f, program, epoll, "no line yet", "")
    // One call takes only the first of these keys. Another Worker has the lock before this one can take the rest.
    const rust = kernel.core!
    const whole = rust.whole.bind(rust)
    rust.whole = (work) => {
      rust.whole = whole
      h.other.kernel.mutex.take()
      return whole(work)
    }
    f.equal("a long line", program.writeText(master, LONG_LINE), 0)
    f.isTrue("a note for the rest", Atomics.exchange(kernel.words, G.Notes, 0) !== 0)
    const { heldLock } = await kernel.recover(OTHER)
    f.isTrue("the Worker held the lock", heldLock)
    tells(f, program, epoll, "the line is through", `${slave} in`)
    f.equal("the whole line", program.readText(slave), LONG_LINE)
    isGood(f, h)
  },
  [CUT_PRINT](f) {
    let step = 0
    while (f.wrong.length === 0 && printsUntil(f, step)) step++
    f.isTrue(`the write is over after ${step} steps`, step > FEWEST_STEPS)
  },
  "room in a pipe"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    program.pipe()
    const [read, write] = [1, 2]
    writes(f, program, write, PIPE_BYTES)
    program.watch(epoll, write, Ready.Out)
    const waits = onWaits(program, { unheard: () => reads(f, program, read, 4095) }, () =>
      reads(f, program, read, 1),
    )
    f.equal("a wait for room", program.wait(epoll, LONG_MS), 0)
    f.equal("it has room", program.told, "2 out")
    f.equal("a page is needed", waits(), 2)
    isGood(f, h)
  },
  "a FIFO that is open for both ends"(f) {
    const [h, program] = programOf()
    makeFifo(h.world)
    const epoll = program.epoll()!
    const fifo = openAs(h, FIFO, Rights.BOTH)
    program.watch(epoll, fifo, Ready.In | Ready.Out | EDGE)
    tells(f, program, epoll, "room", "1 out")
    tells(f, program, epoll, "no change", "")
    writes(f, program, fifo)
    tells(f, program, epoll, "something to read", "1 in+out")
    writes(f, program, fifo, PIPE_BYTES - 100)
    tells(f, program, epoll, "more, and no room", "1 in")
    reads(f, program, fifo, 4096)
    tells(f, program, epoll, "room again", "1 in+out")
    program.close(fifo)
    tells(f, program, epoll, "after its end", "")
    isGood(f, h)
  },
  "the ends of a FIFO"(f) {
    const [h, program] = programOf()
    makeFifo(h.world)
    const epoll = program.epoll()!
    const opens = (rights: Rights): number => openAs(h, FIFO, rights, FdFlag.NONBLOCK)
    const reader = opens(Rights.READ)
    program.watch(epoll, reader)
    tells(f, program, epoll, "before there was a writer", "")
    let writer = 0
    const waits = onWaits(program, () => {
      writer = opens(Rights.WRITE)
      writes(f, new EventProgram(h), writer)
    })
    f.equal("a wait for its writer", program.wait(epoll, LONG_MS), 0)
    f.equal("it has written", program.told, "1 in")
    f.equal("how often it has waited", waits(), 1)
    reads(f, program, reader)
    const ends = onWaits(program, () => new EventProgram(h).close(writer))
    f.equal("a wait for its end", program.wait(epoll, LONG_MS), 0)
    f.equal("nobody writes any more", program.told, "1 hup")
    f.equal("how often it has waited for that", ends(), 1)
    writer = opens(Rights.WRITE)
    tells(f, program, epoll, "with another writer", "")
    program.watch(epoll, writer, Ready.Out)
    tells(f, program, epoll, "it has room", "2 out")
    program.close(reader)
    tells(f, program, epoll, "nobody reads any more", "2 out+err")
    isGood(f, h)
  },
  "a socket that connects takes its watches with it"(f) {
    const [h, program] = programOf()
    const talker = new Talker(f, h)
    const epoll = program.epoll()!
    for (const [index, domain] of [Domain.INET4, Domain.UNIX].entries()) {
      const there = domain === Domain.UNIX ? unix("\0there") : inet(PORT)
      const listener = talker.listener(there)
      const client = talker.socket(domain)
      const copies = Array.from({ length: MOST_MOVED - 1 }, () => h.world.five.dup(client, 0, 0))
      program.watch(epoll, client, Ready.In | Ready.Out | EDGE)
      for (const fd of copies) program.control(epoll, Ctl.ADD, fd, Ready.Out | ONCE)
      program.wait(epoll, 0, MOST_MOVED)
      f.equal("all are told of a new socket", program.moved, MOST_MOVED)
      tells(f, program, epoll, "and nothing more", "")
      f.equal("connect", talker.connect(client, there), 0)
      tells(f, program, epoll, "a connection", `${client} out`)
      f.equal("accept", talker.accept(listener), 0)
      const taken = talker.told
      f.equal("send", talker.send(taken, index), 0)
      tells(f, program, epoll, "what comes", `${client} in+out`)
      f.equal("fill", talker.send(client, index, PIPE_BYTES * 2, Message.DONTWAIT), 0)
      f.equal("receive", talker.receive(taken, PIPE_BYTES), 0)
      tells(f, program, epoll, "room", `${client} in+out`)
      for (const fd of [client, listener, taken, ...copies])
        f.equal(`close ${fd}`, program.close(fd), 0)
      tells(f, program, epoll, "all are closed", "")
    }
    isGood(f, h)
    isInRust(f, h, "connect")
  },
  "a socket that has connected knows nothing of a watch that it had before"(f) {
    const [h, program] = programOf()
    const talker = new Talker(f, h)
    const epoll = program.epoll()!
    const listener = talker.listener(inet(PORT))
    const [client, another] = [talker.socket(), talker.socket()]
    program.watch(epoll, client, Ready.Out | EDGE)
    f.equal("connect", talker.connect(client, inet(PORT)), 0)
    tells(f, program, epoll, "a connection", `${client} out`)
    f.equal("take the watch away", program.control(epoll, Ctl.DEL, client, 0), 0)
    // It gets the row of the one that is gone.
    program.watch(epoll, another, Ready.Out | EDGE)
    tells(f, program, epoll, "a new socket", `${another} out+hup`)
    talker.must("shutdown", client, Shut.WRITE)
    tells(f, program, epoll, "a shutdown of the first", "")
    f.equal("close", program.close(listener), 0)
    tells(f, program, epoll, "a reset of the first", "")
    isGood(f, h)
  },
  "a socket whose connect was refused keeps its watches"(f) {
    const [h, program] = programOf()
    const talker = new Talker(f, h)
    const epoll = program.epoll()!
    const client = talker.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    program.watch(epoll, client, Ready.In | Ready.Out | EDGE)
    tells(f, program, epoll, "a new socket", `${client} out+hup`)
    const there = inet(PORT)
    f.equal("connect to nobody", talker.connect(client, there), NetErrno.INPROGRESS)
    tells(f, program, epoll, "nobody was there", `${client} in+out+err+hup`)
    f.equal("the second connect", talker.connect(client, there), NetErrno.CONNREFUSED)
    tells(f, program, epoll, "it is as new", `${client} out+hup`)
    const listener = talker.listener(there)
    f.equal("the third connect", talker.connect(client, there), 0)
    tells(f, program, epoll, "a connection", `${client} out`)
    f.equal("accept", talker.accept(listener), 0)
    f.equal("send", talker.send(talker.told, 1), 0)
    tells(f, program, epoll, "what comes", `${client} in+out`)
    isGood(f, h)
    isInRust(f, h, "connect")
  },
  "a socket that connects to another computer tells what became of it"(f) {
    const [h, program] = programOf()
    const talker = new Talker(f, h)
    const [gate, settle] = gatewayOf(f, h)
    const epoll = program.epoll()!
    const quick = (): number => {
      const fd = talker.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
      program.watch(epoll, fd, Ready.In | Ready.Out | EDGE)
      tells(f, program, epoll, "a new socket", `${fd} out+hup`)
      f.equal("connect", talker.connect(fd, FAR), NetErrno.INPROGRESS)
      program.wait(epoll, 0)
      return fd
    }
    const refused = quick()
    f.equal("nothing while it connects", program.told, "")
    onWakes({ f, h, program }, () => settle(NetErrno.CONNREFUSED))
    f.equal("a wait for the refusal", program.wait(epoll, LONG_MS), 0)
    f.equal("the refusal", program.told, `${refused} in+out+err+hup`)
    f.equal("the second connect", talker.connect(refused, FAR), NetErrno.CONNREFUSED)
    tells(f, program, epoll, "it is as new", `${refused} out+hup`)
    const [one, other] = talker.pair()
    f.equal("send to somebody else", talker.send(one, 1), 0)
    f.equal("receive", talker.receive(other), 0)
    tells(f, program, epoll, "others with its old pipes", "")
    f.equal("the third connect", talker.connect(refused, FAR), NetErrno.INPROGRESS)
    program.wait(epoll, 0)
    f.equal("nothing while it connects again", program.told, "")
    let end = 0
    onWakes({ f, h, program }, () => (end = settle(0)))
    f.equal("a wait for the connection", program.wait(epoll, LONG_MS), 0)
    f.equal("the connection", program.told, `${refused} out`)
    onWakes({ f, h, program }, () => f.equal("send", gate.send(end, 1), 0))
    f.equal("a wait for what comes", program.wait(epoll, LONG_MS), 0)
    f.equal("what comes", program.told, `${refused} in+out`)
    onWakes({ f, h, program }, () => gate.must("shutdown", end, Shut.WRITE))
    f.equal("a wait for the end", program.wait(epoll, LONG_MS), 0)
    f.equal("the end", program.told, `${refused} in+out`)
    // The end that a gateway holds is the other computer, so a close is a reset.
    onWakes({ f, h, program }, () => f.equal("close", program.close(end), 0))
    f.equal("a wait for the reset", program.wait(epoll, LONG_MS), 0)
    f.equal("the reset", program.told, `${refused} in+out+err+hup`)
    const closing = quick()
    f.equal("close while it connects", program.close(closing), 0)
    tells(f, program, epoll, "one that is closed", "")
    isGood(f, h)
    isInRust(f, h, "connect")
  },
  "a refusal ends every wait for the socket"(f) {
    const [h, program] = programOf()
    const talker = new Talker(f, h)
    const [, settle] = gatewayOf(f, h)
    const epoll = program.epoll()!
    const client = talker.socket()
    program.watch(epoll, client, Ready.In | EDGE)
    tells(f, program, epoll, "a new socket", `${client} hup`)
    // The one that connects sleeps while the `epoll` has a watch.
    onWakes(talker, () => settle(NetErrno.CONNREFUSED))
    f.equal("connect", talker.connect(client, FAR), NetErrno.CONNREFUSED)
    tells(f, program, epoll, "it is as new", `${client} hup`)
    const quick = talker.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    program.watch(epoll, quick, Ready.In | EDGE)
    f.equal("connect without a wait", talker.connect(quick, FAR), NetErrno.INPROGRESS)
    program.wait(epoll, 0)
    onWakes(talker, () => settle(NetErrno.CONNREFUSED))
    f.equal("poll", talker.program.poll(toRead(quick), toWrite(quick)), 0)
    f.equal("what it hears", talker.program.heard, "1 in+err+hup, 2 out+err+hup")
    tells(f, program, epoll, "the refusal", `${quick} in+err+hup`)
    f.equal("the error of it", talker.connect(quick, FAR), NetErrno.CONNREFUSED)
    tells(f, program, epoll, "and it is as new", `${quick} hup`)
    isGood(f, h)
    isInRust(f, h, "connect")
  },
  "a refused socket takes as many watches along as one that connects"(f) {
    const [h, program] = programOf()
    const talker = new Talker(f, h)
    const [, settle] = gatewayOf(f, h)
    const epoll = program.epoll()!
    const client = talker.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    const copies = Array.from({ length: MOST_MOVED - 1 }, () => h.world.five.dup(client, 0, 0))
    for (const fd of copies.concat(client)) program.watch(epoll, fd, Ready.Out | EDGE)
    program.wait(epoll, 0, MOST_MOVED)
    f.equal("all are told of a new socket", program.moved, MOST_MOVED)
    f.equal("connect", talker.connect(client, FAR), NetErrno.INPROGRESS)
    tells(f, program, epoll, "nothing while it connects", "")
    settle(NetErrno.CONNREFUSED)
    program.wait(epoll, 0, MOST_MOVED)
    f.equal("all are told of the refusal", program.moved, MOST_MOVED)
    f.equal("the second connect", talker.connect(client, FAR), NetErrno.CONNREFUSED)
    program.wait(epoll, 0, MOST_MOVED)
    f.equal("all are told that it is as new", program.moved, MOST_MOVED)
    isGood(f, h)
    isInRust(f, h, "connect")
  },
  "a wait"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    program.pipe()
    const [read, write] = [1, 2]
    program.watch(epoll, read)
    program.onPark = () => {}
    const begin = performance.now()
    f.equal("a short time", program.wait(epoll, SHORT_MS), 0)
    f.equal("the time is over", program.told, "")
    f.isTrue("it was over too soon", performance.now() - begin > SHORT_MS - 0.01)
    for (const ms of [LONG_MS, -1]) {
      const waits = onWaits(
        program,
        () => {
          // Somebody else is faster.
          writes(f, program, write)
          reads(f, program, read)
        },
        () => writes(f, program, write),
      )
      f.equal(`a wait of ${ms}`, program.wait(epoll, ms), 0)
      f.equal(`the news of ${ms}`, program.told, "1 in")
      f.equal(`the waits of ${ms}`, waits(), 2)
      reads(f, program, read)
      sleeps(f, h, program, epoll, ms, ms < 0 ? Infinity : ms)
    }
    isGood(f, h)
  },
  "a wait hears of what is ready when its watch comes or changes"(f) {
    const [h, program] = programOf()
    program.pipe()
    writes(f, program, 1)
    const epoll = program.epoll()!
    const other = new EventProgram(h)
    other.by = secondThread(h)
    const isWokenBy = (what: string, act: () => number | undefined): void => {
      const waits = onWaits(other, () => f.equal(what, act(), 0))
      f.equal(`${what}: the wait of another thread`, other.wait(epoll, -1), 0)
      f.equal(`${what}: waits`, waits(), 1)
      f.equal(`${what}: what it tells`, other.told, "0 in")
    }
    isWokenBy("a new watch", () => program.watch(epoll, 0))
    program.control(epoll, Ctl.MOD, 0, 0)
    isWokenBy("a changed one", () => program.control(epoll, Ctl.MOD, 0))
    isGood(f, h)
  },
  "timers and signals say nothing by themselves"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    const [timer, later] = [program.timerfd(Clock.MONOTONIC)!, program.timerfd(Clock.MONOTONIC)!]
    const signals = program.signalfd(-1, setOf(Signal.INT))!
    h.world.signals.changeMask(h.task.slot, MaskChange.Block, 1 << Signal.INT)
    program.watch(epoll, timer, Ready.In | EDGE)
    program.watch(epoll, later)
    program.watch(epoll, signals, Ready.In | EDGE)
    sleeps(f, h, program, epoll, -1, Infinity)
    program.setTime(later, inMs(2 * LONG_MS))
    sleeps(f, h, program, epoll, -1, 2 * LONG_MS)
    program.setTime(timer, inMs(LONG_MS))
    sleeps(f, h, program, epoll, -1, LONG_MS)
    sleeps(f, h, program, epoll, LONG_MS / 2, LONG_MS / 2)
    program.setTime(timer, inMs(1), 1)
    tells(f, program, epoll, "a timer that is due", "1 in")
    tells(f, program, epoll, "it hears only of changes", "")
    program.setTime(later, inMs(1), 1)
    tells(f, program, epoll, "the other one", "2 in")
    tells(f, program, epoll, "it is told as long as it is so", "2 in")
    program.take(later)
    kill(h, h.task.pid, Signal.INT)
    tells(f, program, epoll, "a signal", "3 in")
    f.equal("read it", program.takeSignals(signals), "2 0 0 0")
    onWaits(program, () => void kill(h, h.task.pid, Signal.INT))
    f.equal("a wait for a signal", program.wait(epoll, -1), 0)
    f.equal("the signal", program.told, "3 in")
    isGood(f, h)
  },
  "a signal from the host reaches a signalfd"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const epoll = program.epoll()!
    const signals = program.signalfd(-1, setOf(Signal.INT))!
    h.world.signals.changeMask(h.task.slot, MaskChange.Block, 1 << Signal.INT)
    program.watch(epoll, signals, Ready.In | EDGE)
    tells(f, program, epoll, "nothing", "")
    const absent = 30_000
    f.equal("no such process", h.world.signals.trySignal(absent, Signal.INT), -Errno.SRCH)
    const stale = kernel.core!.signalProcess(h.task.pid, Signal.INT, h.task.slot + 1)
    f.equal("a reused pid", stale, -Errno.SRCH)
    tells(f, program, epoll, "nothing for the new process", "")
    f.equal("send", h.world.signals.kill(h.task.pid, Signal.INT), 0)
    tells(f, program, epoll, "a signal", "1 in")
    tells(f, program, epoll, "only level repeats", "")
    f.equal("read it", program.takeSignals(signals), "2 0 0 0")
    tells(f, program, epoll, "it is taken", "")
    onWaits(program, () => void h.world.signals.kill(h.task.pid, Signal.INT))
    f.equal("a wait for a signal", program.wait(epoll, -1), 0)
    f.equal("the signal", program.told, "1 in")
    isGood(f, h)
  },
  [BROADCAST](f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const sender = h.task.slot
    h.world.programs.beFirst(sender)
    h.as(1)
    const epoll = program.epoll()!
    const signals = program.signalfd(-1, setOf(Signal.INT, Signal.CHLD), Flag.NONBLOCK)!
    h.world.signals.changeMask(
      h.task.slot,
      MaskChange.Block,
      (1 << Signal.INT) | (1 << Signal.CHLD),
    )
    f.equal("watch", program.watch(epoll, signals, Ready.In | EDGE), 0)
    tells(f, program, epoll, "nothing pending", "")
    const everybody = -1
    f.equal("broadcast", h.world.signals.kill(everybody, Signal.INT, sender), 0)
    tells(f, program, epoll, "the broadcast", "1 in")
    f.equal("broadcast again", h.world.signals.kill(everybody, Signal.INT, sender), 0)
    tells(f, program, epoll, "the same signal is still pending", "")
    const child = childOf(h, h.task)
    endProcess(kernel, child.slot, 0)
    tells(f, program, epoll, "a different signal while still readable", "1 in")
    tells(f, program, epoll, "no repeat", "")
    f.equal(
      "both signals",
      program.takeSignals(signals),
      `2 0 0 0, 17 ${ChildCode.EXITED} ${child.pid} 0`,
    )
    tells(f, program, epoll, "drained", "")
    isGood(f, h)
  },
  "a timer is due again while its watch changes"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    const [timer, event] = [program.timerfd(Clock.MONOTONIC)!, program.eventfd(1)!]
    program.watch(epoll, event)
    // Each look finds that its time has come once more.
    program.setTime(timer, { first: 1n, period: 1n })
    program.watch(epoll, timer)
    for (let i = 0; i < 3; i++)
      f.equal("ask anew", program.control(epoll, Ctl.MOD, timer, Ready.In, BigInt(i)), 0)
    tells(f, program, epoll, "both", "2 in, 2 in")
    f.equal("end", program.control(epoll, Ctl.DEL, timer), 0)
    tells(f, program, epoll, "the other one", "2 in")
    isGood(f, h)
  },
  "epolls that watch each other"(f) {
    const [h, program] = programOf()
    const epolls = Array.from({ length: 6 }, () => program.epoll()!)
    const [first, second, third, fourth, fifth, sixth] = epolls as [
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    program.pipe()
    const [read, write] = [6, 7]
    program.watch(first, read)
    f.equal("one", program.watch(second, first), 0)
    f.equal("a circle", program.watch(first, second), -Errno.LOOP)
    f.equal("two", program.watch(third, second), 0)
    f.equal("a wider circle", program.watch(first, third), -Errno.LOOP)
    f.equal("another two", program.watch(fifth, fourth), 0)
    f.equal("all of them", program.watch(fourth, third), 0)
    f.equal("one more on top", program.watch(sixth, fifth), -Errno.LOOP)
    f.equal("beside them", program.watch(sixth, fourth), 0)
    writes(f, program, write)
    tells(f, program, fifth, "news from below", "3 in")
    tells(f, program, sixth, "news for the other one", "3 in")
    reads(f, program, read)
    tells(f, program, fifth, "it is over", "")
    onWaits(program, () => writes(f, program, write))
    f.equal("a wait on top", program.wait(fifth, -1), 0)
    f.equal("news", program.told, "3 in")
    f.equal("close one in the middle", program.close(second), 0)
    tells(f, program, third, "nothing comes through", "")
    tells(f, program, first, "below it all is as before", "6 in")
    isGood(f, h)
  },
  "a chain of epolls that grows at its lower end"(f) {
    const [h, program] = programOf()
    const epolls = Array.from({ length: 6 }, () => program.epoll()!)
    const said = epolls.slice(1).map((inner, i) => program.watch(epolls[i]!, inner))
    f.equal("each one below the last", said.join(), `0,0,0,0,${-Errno.LOOP}`)
    f.isWhole(h)
    isInRust(f, h, "epoll_ctl")
  },
  "a file closes that has all watches there are"(f) {
    const [h, program] = programOf()
    const event = program.eventfd(1)!
    const epolls = [program.epoll()!, program.epoll()!, program.epoll()!]
    let watches = 0
    // The same file under one number after the other, and each epoll watches all of them.
    for (let fd = event; watches < rows.MAX_WATCHES; fd = program.dup(event, 0)!)
      for (const epoll of epolls) if (program.watch(epoll, fd) === 0) watches++
    const others = h.world.kernel.proc(h.task.home, P.FdHigh)
    for (let fd = epolls.at(-1)! + 1; fd < others; fd++) program.close(fd)
    f.equal("the last holder closes it", program.close(event), 0)
    for (const epoll of epolls) tells(f, program, epoll, "nothing is left", "")
    f.equal("a new watch", program.watch(epolls[0]!, program.eventfd(1)!), 0)
    isGood(f, h)
  },
  async "a watched file without a holder closes when a Worker is lost"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const [epoll, event] = [program.epoll()!, program.eventfd(1)!]
    f.equal("watch", program.watch(epoll, event), 0)
    // It is told as long as the number is there, so there is something that can go.
    tells(f, program, epoll, "its news before", `${event} in`)
    const file = kernel.file(h.task.home, event)
    // Another Worker has let go of it under the lock, and is lost before the watches are gone.
    new LockKeeper(kernel, OTHER).take()
    setProcessWord(kernel, h.task.home, P.Fds + event, 0)
    kernel.words[FILE_BASE + file * F.WORDS + F.Refs] = 0
    const { heldLock } = await kernel.recover(OTHER)
    f.isTrue("the Worker held the lock", heldLock)
    f.equal("what it is now", kernel.fileWord(file, F.Kind), FileKind.Free)
    tells(f, program, epoll, "its news are gone too", "")
    isGood(f, h)
  },
  "a file that closes, and an epoll that closes"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const [epoll, other] = [program.epoll()!, program.epoll()!]
    program.pipe()
    const [read, write] = [2, 3]
    const [timer, event] = [program.timerfd(Clock.MONOTONIC)!, program.eventfd(1)!]
    for (const fd of [read, write, timer, event])
      for (const each of [epoll, other])
        f.equal(`watch ${fd}`, program.watch(each, fd, Ready.In | Ready.Out), 0)
    program.dup(read, 9)
    f.equal("close one of two", program.close(read), 0)
    writes(f, program, write)
    // As on Linux: the file is still open.
    tells(f, program, epoll, "the watch stays", "3 out, 5 in+out, 2 in")
    program.close(9)
    tells(f, program, epoll, "without the reader", "3 out+err, 5 in+out")
    const file = kernel.file(h.task.home, event)
    f.equal("watches of the event", kernel.fileWord(file, F.Watches), 2)
    f.equal("close an epoll", program.close(epoll), 0)
    f.equal("watches afterwards", kernel.fileWord(file, F.Watches), 1)
    f.equal("a wait with it", program.wait(epoll, 0), -Errno.BADF)
    tells(f, program, other, "the other one", "3 out+err, 5 in+out")
    for (const fd of [write, timer, event]) f.equal(`close ${fd}`, program.close(fd), 0)
    tells(f, program, other, "nothing is left", "")
    f.equal("its watches", auditEpolls(h.world.kernel).length, 0)
    f.isWhole(h)
  },
  "a copy takes the place of a watched file"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const [epoll, event] = [program.epoll()!, program.eventfd(1)!]
    program.pipe()
    const [read, write] = [2, 3]
    for (const fd of [event, read]) program.watch(epoll, fd)
    const files = [event, read, write].map((fd) => kernel.file(h.task.home, fd))
    for (const fd of [event, read]) f.equal(`onto ${fd}`, program.dup(write, fd, DupFlag.EXACT), fd)
    f.equal("holders", files.map((file) => kernel.fileWord(file, F.Refs)).join(), "0,0,3")
    tells(f, program, epoll, "nobody has the watched ones any more", "")
    h.world.by.setSignal(h.task, Signal.PIPE, SignalMode.IGNORE)
    program.list([BUFFER, 1])
    f.equal("no reader is left", program.write(event), Errno.PIPE)
    f.equal("one onto its like", program.dup(write, event, DupFlag.EXACT), event)
    f.equal("still three", kernel.fileWord(files[2]!, F.Refs), 3)
    isInRust(f, h, "fd_dup")
    isGood(f, h)
  },
  "a process ends with its epoll"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const child = childOf(h, h.task)
    program.by = child
    program.pipe()
    const [first, second] = [program.epoll()!, program.epoll()!]
    program.watch(first, 0)
    program.watch(second, first)
    program.watch(second, 1, Ready.Out)
    program.watch(second, program.eventfd(3)!)
    program.watch(second, program.signalfd(-1, 1n)!)
    endProcess(kernel, child.slot, 0)
    const used = (first: number, words: number, count: number): number =>
      Array.from({ length: count }, (_, i) => h.world.words[first + i * words]!).filter(Boolean)
        .length
    f.equal("epolls", used(rows.EPOLL_BASE, rows.Epoll.WORDS, rows.MAX_EPOLLS), 0)
    f.equal("watches", used(rows.WATCH_BASE, rows.Watch.WORDS, rows.MAX_WATCHES), 0)
    f.equal("events", used(rows.EVENT_BASE, rows.Event.WORDS, rows.MAX_EVENTS), 0)
    f.equal("signals", used(rows.SIGNAL_BASE, rows.SignalFile.WORDS, rows.MAX_SIGNAL_FILES), 0)
    f.isWhole(h)
  },
  "every handler ends a wait"(f) {
    const [h, program] = programOf()
    const epoll = program.epoll()!
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let ran = 0
    program.place.seat.dispatch = () => {
      if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
      ran++
      return RAN_AND_RESTARTS
    }
    for (const ms of [LONG_MS, -1]) {
      onWaits(program, () => void h.world.signals.kill(h.task.pid, Signal.INT))
      f.equal(`a wait of ${ms}`, program.wait(epoll, ms), -Errno.INTR)
      f.equal(`its count`, program.moved, undefined)
    }
    f.equal("handlers that ran", ran, 2)
    isGood(f, h)
  },
  "another thread closes the epoll of a wait"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const other = new EventProgram(h)
    other.by = secondThread(h)
    const [epoll, event] = [program.epoll()!, program.eventfd(0)!]
    program.watch(epoll, event)
    const file = kernel.file(h.task.home, epoll)
    onWaits(program, () => {
      f.equal("close", other.close(epoll), 0)
      f.equal("add", other.add(event, 1n), 0)
    })
    f.equal("the wait goes on with its file", program.wait(epoll, -1), 0)
    f.equal("the news", program.told, "1 in")
    f.equal("the file is closed afterwards", kernel.fileWord(file, F.Kind), 0)
    f.equal("a file that the thread keeps", kernel.proc(h.task.slot, P.Uses), 0)
    isGood(f, h)
  },
  "no room for one more"(f) {
    const [h, program] = programOf()
    const epolls = Array.from({ length: rows.MAX_EPOLLS }, () => program.epoll()!)
    f.equal("the last one", epolls.at(-1), rows.MAX_EPOLLS - 1)
    f.equal("one more", program.epoll(), -Errno.MFILE)
    const events = Array.from({ length: rows.MAX_WATCHES / rows.MAX_EPOLLS + 1 }, () =>
      program.eventfd(1)!,
    )
    const last = events.pop()!
    for (const epoll of epolls)
      for (const fd of events) if (program.watch(epoll, fd) !== 0) f.isTrue("a watch failed", false)
    f.equal("one watch more", program.watch(0, last), -Errno.NOSPC)
    f.equal("change one", program.control(0, Ctl.MOD, events[0]!, Ready.In, 77n), 0)
    f.equal("end one", program.control(0, Ctl.DEL, events[1]!), 0)
    f.equal("then there is room", program.watch(0, last), 0)
    isGood(f, h)
  },
}

stopClock()
const core = coreNamed(process.env.LAB_CORE)
await chooseCore(core, coreFile)
await runCases(cases, (name) => core !== Core.CHECKED && name === CUT_PRINT)
