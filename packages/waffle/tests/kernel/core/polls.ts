/**
 * What `poll` answers about each kind of open file, and what ends its wait.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/polls.ts [CASE...]`.
 */
// First, before anybody keeps the clock.
import { everyLook } from "./moving-clock.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, FdFlag, SignalMode } from "../../../kernel/abi/wire.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { Ioctl } from "../../../kernel/tables/termios.ts"
import { setShared, sharedNow, wallNow } from "../../../store/clock.ts"
import { Errno, F, I, P, PIPE_BASE, Signal } from "../../../kernel/tables/layout.ts"
import { comparisonKernel } from "../host-reply.ts"
import { stopClock, WORKER } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram, inMs, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, holdsTime, isInRust, onWaits, runCases } from "./findings.ts"
import { type Asked, atMoment, forEnd, forErrors, inTime, toRead, toWrite } from "./polling.ts"
import { Asleep, BUFFER, OUT, Program } from "./program.ts"
import { openAs, Rights, socketPair } from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { Timing } from "./timers.ts"
import { chooseCore } from "./version.ts"
import { Watching } from "./watching.ts"

const PIPE_BYTES = 65536
const LITTLE = 100
const LONG_MS = 100_000
const SHORT_MS = 20
const AN_HOUR_MS = 3_600_000
const STEP_MS = 3
const RAN_AND_RESTARTS = 1 | 2
const NO_SUCH_FD = 40
const HIGHEST = 0xffff_ffff
/** More than one call may ask. */
const TOO_MANY = 1025
/** The clocks that a poll can name, and how to read them. */
const CLOCKS = [
  [Clock.REALTIME, wallNow],
  [Clock.MONOTONIC, sharedNow],
] as const

function asks(f: Findings, program: Program, what: string, want: string, ...asked: Asked[]): void {
  f.equal(what, program.poll(...asked), 0)
  f.equal(`${what}, the answers`, program.heard, want)
}
function writes(f: Findings, program: Program, fd: number, bytes = LITTLE): void {
  program.list([BUFFER, bytes])
  f.equal(`write to ${fd}`, program.write(fd), 0)
}
function reads(f: Findings, program: Program, fd: number, bytes = PIPE_BYTES): void {
  program.list([BUFFER, bytes])
  f.equal(`read of ${fd}`, program.read(fd), 0)
}
/** An `eventfd` with this number in it. */
function eventWith(h: Hand, low: number, high = 0): number {
  const program = new EventProgram(h)
  const fd = program.eventfd(low)!
  if (high > 0) program.add(fd, BigInt(high) << 32n)
  return fd
}
const signalFile = (h: Hand, signal: Signal): number =>
  new EventProgram(h).signalfd(-1, setOf(signal))!
/** The page can make a pipe that wakes `source` with the first request for its bytes. Its ends are descriptors of `source`. Answers the reading one. */
function deferredPipe(f: Findings, { world: { kernel, processes } }: Hand, source: number): number {
  const { core } = kernel
  const made = core ? core.pipes(source, 1, true) : processes.pipes(source, 1)
  if (typeof made === "number") throw new Error(`no pipe: ${made}`)
  const read = made[0]![0]
  const row = PIPE_BASE + kernel.fileWord(kernel.file(source, read), F.Target) * I.WORDS + I.Source
  if (!core) {
    const owner = comparisonKernel(kernel)
    owner.update(() => owner.set(row, source + 1))
  }
  f.equal("who hears of the first request", kernel.words[row], source + 1)
  return read
}
/** That this poll has to wait, and after how many milliseconds it would look again. */
function sleeps(f: Findings, h: Hand, program: Program, wanted: number, ...asked: Asked[]): void {
  let sleeps = 0
  program.onPark = () => {
    sleeps = h.task.deadline - performance.now()
    throw new Asleep("it waits")
  }
  f.equal("a poll that has to wait", program.poll(...asked), undefined)
  const isSo =
    wanted === Infinity ? sleeps === wanted : sleeps > wanted - 10_000 && sleeps <= wanted
  f.isTrue(`it looks again in ${sleeps} ms instead of ${wanted}`, isSo)
}

const cases: Readonly<Record<string, Case>> = {
  "only the first request for readable data wakes a deferred pipe source"(f) {
    const h = new Hand(false)
    const { kernel, by } = h.world
    eventsOf(h.world)
    const program = new EventProgram(h)
    const [read, poll, watch, count, writer] = [0, 2, 4, 6, 7]
    const source = h.task.slot
    for (const fd of [read, poll, watch, count])
      f.equal("where it is read", deferredPipe(f, h, source), fd)
    // The child has the same ends, and asks.
    const reader = (program.by = childOf(h, h.task, WORKER))
    const before = kernel.proc(source, P.Wake)
    const wakes = () => kernel.proc(source, P.Wake) - before
    const now = inTime(Clock.MONOTONIC, 0)
    f.equal("poll for errors", program.poll(forErrors(poll), now), 0)
    f.equal("only a writer asks", program.ioctl(writer, Ioctl.FIONREAD), 0)
    writes(f, program, writer)
    f.equal("bytes already there", program.ioctl(count, Ioctl.FIONREAD), 0)
    f.equal("bytes available", program.view.getInt32(OUT, true), LITTLE)
    f.equal("poll with data", program.poll(toRead(count), now), 0)
    reads(f, program, count)
    f.equal("no request for data", wakes(), 0)
    f.equal("nonblocking", by.setFlags(reader, read, FdFlag.NONBLOCK), 0)
    program.list([BUFFER, 1])
    f.equal("an empty pipe", program.read(read), Errno.AGAIN)
    f.equal("the source heard the read", wakes(), 1)
    // A timer after the pipe used to make Rust retry after it had already queued the wake.
    const timer = program.timerfd(Clock.MONOTONIC)!
    f.equal("arm a timer", program.setTime(timer, inMs(LONG_MS)), 0)
    f.equal("poll with an armed timer", program.poll(toRead(poll), toRead(timer), now), 0)
    f.equal("the source heard the poll", wakes(), 2)
    const epoll = program.epoll()!
    f.equal("watch for data", program.watch(epoll, watch), 0)
    f.equal("no data yet", program.wait(epoll, 0), 0)
    f.equal("the source heard epoll", wakes(), 3)
    f.equal("poll all three", program.poll(toRead(read), toRead(poll), toRead(watch), now), 0)
    f.equal("ask about an empty pipe", program.ioctl(count, Ioctl.FIONREAD), 0)
    f.equal("nothing to read yet", program.view.getInt32(OUT, true), 0)
    f.equal("the source heard the request for a count", wakes(), 4)
    f.equal("ask again", program.ioctl(count, Ioctl.FIONREAD), 0)
    f.equal("no second request", wakes(), 4)
    f.isWhole(h)
    isInRust(f, h, "fd_read", "poll_oneoff", "epoll_ctl", "epoll_pwait", "tty_ioctl")
  },
  "a pipe, from both ends"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    const both = [toRead(0), toWrite(1), toWrite(0), toRead(1), forErrors(0)]
    asks(f, program, "an empty pipe", "2 out", ...both)
    writes(f, program, 1)
    asks(f, program, "one with something in it", "1 in, 2 out", ...both)
    writes(f, program, 1, PIPE_BYTES - LITTLE)
    asks(f, program, "a full one", "1 in", ...both)
    reads(f, program, 0, 4095)
    asks(f, program, "less room than a page", "1 in", ...both)
    reads(f, program, 0, 1)
    asks(f, program, "room for a page", "1 in, 2 out", ...both)
    program.close(1)
    asks(f, program, "without a writer", "1 in+hup, 2 invalid, 3 hup, 4 invalid, 5 hup", ...both)
    program.pipe()
    program.close(1)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a pipe that nobody reads"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    program.close(0)
    asks(f, program, "its writer", "1 out+err, 2 err, 3 err", toWrite(1), toRead(1), forErrors(1))
    isInRust(f, h, "poll_oneoff")
  },
  "a FIFO, from each end"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    makeFifo(h.world)
    const opens = (rights: Rights): number => openAs(h, FIFO, rights, FdFlag.NONBLOCK)
    f.equal("its reader", opens(Rights.READ), 0)
    f.equal("before there was a writer: a poll", program.poll(toRead(0), toWrite(0)), undefined)
    f.equal("its writer", opens(Rights.WRITE), 1)
    const both = [toRead(0), toWrite(1), toWrite(0), toRead(1)]
    asks(f, program, "an empty one", "2 out", ...both)
    writes(f, program, 1)
    asks(f, program, "one with something in it", "1 in, 2 out", ...both)
    writes(f, program, 1, PIPE_BYTES - LITTLE)
    asks(f, program, "a full one", "1 in", ...both)
    program.close(1)
    asks(f, program, "without a writer", "1 in+hup, 2 hup", toRead(0), forErrors(0))
    reads(f, program, 0)
    asks(f, program, "with nothing in it", "1 hup", toRead(0))
    f.equal("another writer", opens(Rights.WRITE), 1)
    f.equal("nobody has hung up now: a poll", program.poll(toRead(0)), undefined)
    program.close(0)
    asks(f, program, "without a reader", "1 out+err, 2 err", toWrite(1), forErrors(1))
    f.equal("another reader", opens(Rights.READ), 0)
    asks(f, program, "one that somebody reads again", "2 out", ...both)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff", "fd_close")
  },
  "a FIFO that is open for both ends"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    makeFifo(h.world)
    f.equal("its descriptor", openAs(h, FIFO, Rights.BOTH), 0)
    const both = [toRead(0), toWrite(0)]
    asks(f, program, "an empty one", "2 out", ...both)
    const comes = onWaits(program, () => writes(f, other, 0))
    asks(f, program, "a wait for something to read", "1 in", toRead(0))
    f.equal("waits for something to read", comes(), 1)
    asks(f, program, "one with something in it", "1 in, 2 out", ...both)
    writes(f, program, 0, PIPE_BYTES - LITTLE)
    asks(f, program, "a full one", "1 in", ...both)
    const goes = onWaits(program, () => reads(f, other, 0, 4096))
    asks(f, program, "a wait for room", "1 out", toWrite(0))
    f.equal("waits for room", goes(), 1)
    f.equal("a reader more", openAs(h, FIFO, Rights.READ), 1)
    program.close(1)
    asks(f, program, "it reads what it writes, so nothing is over", "1 in, 2 out", ...both)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff", "fd_close")
  },
  "files, and what is not open"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    h.open("/etc/passwd")
    h.open("/dev/null")
    h.open("/etc")
    asks(f, program, "files", "1 in, 2 in, 3 out", toRead(0), toRead(1), toWrite(2), forErrors(0))
    for (const fd of [NO_SUCH_FD, -1, 1 << 20])
      asks(f, program, `descriptor ${fd}`, "1 invalid, 2 in", toRead(fd), toRead(0))
    isInRust(f, h, "poll_oneoff")
  },
  "an eventfd"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [empty, some, full] = [
      eventWith(h, 0),
      eventWith(h, 7),
      eventWith(h, HIGHEST - 1, HIGHEST),
    ]
    const all = [empty, some, full].flatMap((fd) => [toRead(fd), toWrite(fd)])
    asks(f, program, "with nothing, with 7 and with the most", "2 out, 3 in, 4 out, 5 in", ...all)
    const high = eventWith(h, 0, 1)
    asks(f, program, "with a number above 32 bits", "1 in, 2 out", toRead(high), toWrite(high))
    isInRust(f, h, "poll_oneoff")
  },
  "a timer"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const [off, due, later] = [timing.create(), timing.create(), timing.create()]
    timing.set(due, -1)
    timing.set(later, LONG_MS)
    const all = [off, due, later].map(toRead)
    asks(f, program, "one of three is due", "2 in", ...all)
    asks(f, program, "and still is, with nothing else", "1 in", toRead(due), toWrite(due))
    sleeps(f, h, program, LONG_MS, toRead(off), toRead(later))
    sleeps(f, h, program, Infinity, toRead(off))
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "the file of a signal"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    const [ours, others] = [signalFile(h, Signal.INT), signalFile(h, Signal.TSTP)]
    h.world.signals.changeMask(h.task.slot, MaskChange.Block, 1 << Signal.INT)
    f.equal("no signal: a poll", program.poll(toRead(ours), toRead(others)), undefined)
    h.world.signals.kill(h.task.pid, Signal.INT)
    asks(f, program, "one of the two", "1 in", toRead(ours), toRead(others), toWrite(ours))
    isInRust(f, h, "poll_oneoff")
  },
  "an epoll, and one that watches it"(f) {
    const h = new Hand(false)
    const [program, watching, timing] = [new Program(h), new Watching(h), new Timing(h)]
    program.pipe()
    const [inner, outer] = [watching.create(), watching.create()]
    watching.control(inner, Ctl.ADD, 0, Ready.In)
    watching.control(outer, Ctl.ADD, inner, Ready.In)
    const both = [toRead(inner), toRead(outer), toWrite(inner)]
    f.equal("without news: a poll", program.poll(...both), undefined)
    writes(f, program, 1)
    asks(f, program, "with news", "1 in, 2 in", ...both)
    reads(f, program, 0)
    f.equal("news that is over: a poll", program.poll(...both), undefined)
    const timer = timing.create()
    watching.control(inner, Ctl.ADD, timer, Ready.In)
    timing.set(timer, LONG_MS)
    sleeps(f, h, program, LONG_MS, toRead(outer))
    timing.set(timer, -1)
    asks(f, program, "once it is due", "1 in, 2 in", ...both)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "each kind of file ends the wait of a poll"(f) {
    const h = new Hand(false)
    const [program, writer, timing] = [new Program(h), new Program(h), new Timing(h)]
    const watching = new Watching(h)
    const counter = new EventProgram(h)
    program.pipe()
    program.pipe()
    writes(f, program, 3, PIPE_BYTES)
    const [empty, full] = [eventWith(h, 0), eventWith(h, HIGHEST - 1, HIGHEST)]
    const timer = timing.create()
    const signals = signalFile(h, Signal.INT)
    const epoll = watching.create()
    program.pipe()
    const [watched, watchedEnd] = [9, 10]
    watching.control(epoll, Ctl.ADD, watched, Ready.In)
    h.world.signals.changeMask(h.task.slot, MaskChange.Block, 1 << Signal.INT)
    const all = [toRead(0), toWrite(3), toRead(empty), toWrite(full)].concat(
      [timer, signals, epoll].map(toRead),
    )
    const isFull = (BigInt(HIGHEST) << 32n) | BigInt(HIGHEST - 1)
    const acts: Readonly<Record<string, readonly [act: () => void, undo: () => void]>> = {
      "1 in": [() => writes(f, writer, 1), () => reads(f, writer, 0)],
      "2 out": [() => reads(f, writer, 2, 4096), () => writes(f, writer, 3, 4096)],
      "3 in": [() => void counter.add(empty, 1n), () => void counter.take(empty)],
      "4 out": [() => void counter.take(full), () => void counter.add(full, isFull)],
      "5 in": [() => timing.set(timer, -1), () => timing.set(timer, undefined)],
      "6 in": [
        () => void h.world.signals.kill(h.task.pid, Signal.INT),
        () => {
          f.equal("take the pending signal", program.takeSignal(setOf(Signal.INT), 0n), 0)
          f.equal("which signal", program.taken[0], Signal.INT)
        },
      ],
      "7 in": [() => writes(f, writer, watchedEnd), () => reads(f, writer, watched)],
    }
    for (const [want, [act, undo]] of Object.entries(acts)) {
      const waits = onWaits(program, act)
      asks(f, program, `a wait for ${want}`, want, ...all)
      f.equal(`${want}: waits`, waits(), 1)
      undo()
    }
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "both sides of a socket end the wait of a poll"(f) {
    const h = new Hand(false)
    eventsOf(h.world)
    const [program, other] = [new Program(h), new Program(h)]
    socketPair(h, true)
    const [here, there] = [0, 1]
    program.list([BUFFER, PIPE_BYTES])
    while (program.write(here) === 0) continue
    const all = [toRead(here), toWrite(here)]
    let waits = onWaits(program, () => reads(f, other, there))
    asks(f, program, "a wait for room", "2 out", ...all)
    f.equal("waits for room", waits(), 1)
    while (program.write(here) === 0) continue
    waits = onWaits(program, () => writes(f, other, there))
    asks(f, program, "a wait for bytes", "1 in", ...all)
    f.equal("waits for bytes", waits(), 1)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a clock ends a poll"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    holdsTime((time) => {
      const moment = (): number => performance.timeOrigin + time.at + SHORT_MS
      const { REALTIME, MONOTONIC } = Clock
      for (const [what, wanted, ask] of [
        ["no time at all", 0, () => inTime(MONOTONIC, 0)],
        ["a while", SHORT_MS, () => inTime(MONOTONIC, SHORT_MS)],
        ["a while on the other clock", SHORT_MS, () => inTime(REALTIME, SHORT_MS)],
        ["a moment", SHORT_MS, () => atMoment(MONOTONIC, moment())],
        ["a moment on the other clock", SHORT_MS, () => atMoment(REALTIME, moment())],
      ] as const) {
        let waits = 0
        program.onPark = () => {
          waits++
          time.at += STEP_MS
        }
        asks(f, program, what, "2 time", toRead(0), ask())
        f.equal(`${what}: how often it waits`, waits, Math.ceil(wanted / STEP_MS))
      }
    })
    onWaits(program, () => writes(f, program, 1))
    const ask = [inTime(Clock.MONOTONIC, LONG_MS), toRead(0)]
    asks(f, program, "a file that is ready before", "2 in", ...ask)
    asks(f, program, "and one that is ready at once", "2 in", inTime(Clock.MONOTONIC, 0), toRead(0))
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a poll until a moment asks the clock that it names"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    // Somebody has set the computer's clock back by an hour since the page began.
    setShared(performance.timeOrigin + AN_HOUR_MS)
    try {
      for (const [clock, now] of CLOCKS)
        sleeps(f, h, program, LONG_MS, toRead(0), atMoment(clock, now() + LONG_MS))
      const [moment, sooner] = [atMoment(Clock.REALTIME, wallNow() + LONG_MS), LONG_MS / 2]
      sleeps(f, h, program, sooner, moment, inTime(Clock.MONOTONIC, sooner))
      sleeps(f, h, program, LONG_MS, moment, inTime(Clock.REALTIME, 2 * LONG_MS))
    } finally {
      setShared(performance.timeOrigin)
    }
    isInRust(f, h, "poll_oneoff")
  },
  "the sooner of a timer and the time of the call counts"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    for (const [time, call] of [
      [LONG_MS, 2 * LONG_MS],
      [2 * LONG_MS, LONG_MS],
    ] as const) {
      timing.set(timer, time)
      sleeps(f, h, program, LONG_MS, toRead(timer), inTime(Clock.MONOTONIC, call))
    }
    const [sooner, later] = [timer, timing.create()]
    timing.set(sooner, LONG_MS)
    timing.set(later, 2 * LONG_MS)
    sleeps(f, h, program, LONG_MS, toRead(sooner), toRead(later))
    sleeps(f, h, program, LONG_MS, toRead(later), toRead(sooner))
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a timer comes due for all of one poll or for none of it"(f) {
    const h = new Hand(false)
    const [program, watching, timing] = [new Program(h), new Watching(h), new Timing(h)]
    const [timer, inner] = [timing.create(), watching.create()]
    watching.control(inner, Ctl.ADD, timer, Ready.In)
    const copies = [timer, inner].map((fd) => program.dup(fd, 0)!)
    const asked = [timer, inner].concat(copies, timer, inner).map(toRead)
    const all = asked.map((_, index) => `${index + 1} in`).join(", ")
    const heard = new Set<string>()
    // The clock goes on with each look at it, so the timer comes due between two looks, sooner or later in a poll.
    everyLook(STEP_MS, () => {
      for (let looks = 0; looks < 3 * asked.length; looks++) {
        timing.set(timer, (looks + 0.5) * STEP_MS)
        for (let polls = 0; polls <= looks + 1; polls++) {
          f.equal("a poll", program.poll(...asked, inTime(Clock.MONOTONIC, 0)), 0)
          heard.add(program.heard.replace(/(, )?\d+ time$/, ""))
        }
      }
    })
    f.equal("what the polls heard", Array.from(heard).toSorted().join(" | "), ` | ${all}`)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "somebody else takes what a poll was woken for"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    program.pipe()
    const act = (): void => {
      writes(f, other, 1)
      reads(f, other, 0)
    }
    const waits = onWaits(program, act, act, () => writes(f, other, 1))
    asks(f, program, "poll", "1 in", toRead(0))
    f.equal("waits", waits(), 3)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a poll keeps its time while another program asks for something else"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    program.pipe()
    program.pipe()
    writes(f, other, 3)
    const untils: number[] = []
    program.onPark = () => {
      untils.push(h.task.deadline)
      if (untils.length > 1) throw new Asleep("it waits again")
      asks(f, other, "the other one", "1 in, 2 in", toRead(2), toRead(2))
    }
    const asked = [toRead(0), inTime(Clock.MONOTONIC, LONG_MS)]
    f.equal("a poll that has to wait", program.poll(...asked), undefined)
    f.equal("when it looks again", untils[1], untils[0])
    f.isTrue("it has no time", untils[0] !== Infinity)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a poll asks its clock anew when something has woken it"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    program.pipe()
    const untils: number[] = []
    program.onPark = () => {
      untils.push(h.task.deadline)
      if (untils.length > 1) throw new Asleep("it waits again")
      // Only a test can set this clock. A poll asks the computer's clock in the same way, and that one anybody can set.
      setShared(performance.timeOrigin + LONG_MS)
      writes(f, other, 1)
      reads(f, other, 0)
    }
    try {
      const asked = [toRead(0), atMoment(Clock.MONOTONIC, sharedNow() + 2 * LONG_MS)]
      f.equal("a poll that has to wait", program.poll(...asked), undefined)
    } finally {
      setShared(performance.timeOrigin)
    }
    f.equal("how much sooner it looks again", Math.round(untils[0]! - untils[1]!), LONG_MS)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "every handler ends a poll"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let handled = 0
    program.place.seat.dispatch = () => {
      if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
      handled++
      return RAN_AND_RESTARTS
    }
    onWaits(program, () => void h.world.signals.kill(h.task.pid, Signal.INT))
    f.equal("poll", program.poll(toRead(0)), Errno.INTR)
    f.equal("its count", program.moved, undefined)
    f.equal("handlers that ran", handled, 1)
    onWaits(program, () => void h.world.signals.kill(h.task.pid, Signal.INT))
    f.equal("ppoll", program.ppoll(undefined, toRead(0)), -Errno.INTR)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "another thread closes what a poll waits for"(f) {
    const h = new Hand(false)
    const [program, other] = [new Program(h), new Program(h)]
    program.pipe()
    program.pipe()
    other.by = secondThread(h)
    onWaits(program, () => {
      f.equal("close", h.world.by.close(other.by!, 0), 0)
      writes(f, other, 3)
    })
    asks(f, program, "poll", "1 invalid, 2 in", toRead(0), toRead(2))
    f.equal("a file that the thread keeps", h.world.kernel.proc(h.task.slot, P.Uses), 0)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a poll whose descriptor becomes a FIFO while it waits has only the time that is left"(f) {
    const h = new Hand(false)
    const { by } = h.world
    const [program, other] = [new Program(h), new Program(h)]
    makeFifo(h.world)
    program.pipe()
    f.equal("open", program.open(FIFO, Rights.BOTH), 0)
    const fifo = program.opened!
    const second = (other.by = secondThread(h))
    const due: number[] = []
    onWaits(
      program,
      () => {
        due.push(h.task.deadline)
        const begin = performance.now()
        while (performance.now() - begin < SHORT_MS);
        writes(f, other, 1)
        reads(f, other, 0)
        f.equal("dup2", by.dup(second, fifo, 0, true, false), 0)
      },
      () => {
        due.push(h.task.deadline)
        throw new Asleep("it waits for the FIFO")
      },
    )
    f.equal("poll", program.poll(toRead(0), inTime(Clock.MONOTONIC, LONG_MS)), undefined)
    f.equal("waits", due.length, 2)
    f.equal("when the second one ends", due[1], due[0])
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "a ppoll with a mask lets a signal in"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    program.pipe()
    writes(f, program, 1)
    f.equal("ready", program.ppoll(1n << BigInt(Signal.INT - 1), toRead(0)), 0)
    f.equal("the answer", program.heard, "1 in")
    f.equal("the mask afterwards", kernel.proc(h.task.slot, P.Blocked), 0)
    f.equal("without a mask", program.ppoll(undefined, toRead(0), toWrite(1)), 0)
    f.equal("the answers", program.heard, "1 in, 2 out")
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
  "none, many and too many questions"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    f.equal("none", program.poll(), Errno.INVAL)
    writes(f, program, 1)
    const many = Array.from({ length: TOO_MANY }, (_, i) =>
      i % 100 === 99 ? toRead(0) : toRead(1),
    )
    f.equal("too many", program.poll(...many), Errno.INVAL)
    asks(
      f,
      program,
      "as many as there may be",
      Array.from({ length: 10 }, (_, i) => `${i * 100 + 99} in`).join(", "),
      ...many.slice(1),
    )
    const mixed = [toRead(0), forEnd(0), inTime(Clock.MONOTONIC, 0)]
    asks(f, program, "of all kinds", "1 in", ...mixed)
    f.isWhole(h)
  },
  "a poll wakes nobody and is woken by whoever it waits for"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h)
    program.pipe()
    const child = childOf(h, h.task, WORKER)
    const woken = new Set<number>()
    kernel.onWake = (slot) => void woken.add(slot)
    program.by = child
    f.equal("the child's poll", program.poll(toRead(0), toWrite(0)), undefined)
    program.by = undefined
    f.equal("woken by a poll", Array.from(woken).join(), "")
    writes(f, program, 1)
    f.equal("woken by a write", Array.from(woken).join(), `${child.slot}`)
    f.isWhole(h)
    isInRust(f, h, "poll_oneoff")
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
