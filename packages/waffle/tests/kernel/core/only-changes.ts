/**
 * What a timer, a `signalfd`, an `eventfd` and a pipe tell an `epoll` that wants to hear only of changes, and how far a timer counts.
 * The order is that of Linux.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/only-changes.ts [CASE...]`.
 */
// First, before anybody keeps the clock.
import { everyLook } from "./moving-clock.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, FdFlag } from "../../../kernel/abi/wire.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { BLOCK_BYTES, Job, PROC_BASE, Errno, P, Signal } from "../../../kernel/tables/layout.ts"
import { Ctl, Flag, TimerFlag } from "../../../kernel/tables/events.ts"
import { setShared, sharedNow, wallNow } from "../../../store/clock.ts"
import { stopClock } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { coreNamed } from "./builds.ts"
import { comesDue, EDGE, EventProgram, inMs, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { inTime, toRead } from "./polling.ts"
import { BUFFER } from "./program.ts"
import { kill, openAs, Rights } from "./programs.ts"
import { secondThread } from "./relatives.ts"
import { Kind, KINDS, newEnds } from "./two-ends.ts"
import { chooseCore } from "./version.ts"
import { auditEpolls } from "../audit/epolls.ts"

const LONG_MS = 100_000
const NO_SUCH_FD = 40
/** A pipe has room while so many bytes go in at once. */
const STEP = 4096
/** Its time comes with each look at the clock. */
const ALWAYS = { first: 1n, period: 1n }

function programOf(): readonly [h: Hand, program: EventProgram, other: EventProgram] {
  const h = new Hand(false)
  const other = new EventProgram(h)
  other.by = secondThread(h)
  h.task.threaded = true
  return [h, new EventProgram(h), other]
}
function isGood(f: Findings, h: Hand): void {
  f.isWhole(h)
  f.equal("the rows of epoll", auditEpolls(h.world.kernel).join("; "), "")
  isInRust(f, h, "epoll_ctl", "epoll_pwait", "fd_read", "timerfd_settime", "timerfd_gettime")
}
/** What an `epoll` tells now, and that it says so only once. */
function tells(
  f: Findings,
  program: EventProgram,
  epoll: number,
  what: string,
  want: string,
): void {
  for (const [when, news] of [
    [what, want],
    [`${what}, once more`, ""],
  ] as const) {
    f.equal(when, program.wait(epoll, 0), 0)
    f.equal(`${when}: the events`, program.told, news)
  }
}
/** An `epoll` that hears only of changes of this file, or of an `epoll` that watches it. */
function hearsChanges(f: Findings, program: EventProgram, fd: number, isBetween = false): number {
  const between = isBetween ? program.epoll()! : fd
  if (isBetween) f.equal("watch it", program.watch(between, fd), 0)
  const epoll = program.epoll()!
  f.equal("watch", program.watch(epoll, between, Ready.In | EDGE), 0)
  return epoll
}

/** A poll takes nothing, and says of a timer whether there is something to read. */
function looks(
  f: Findings,
  program: EventProgram,
  timer: number,
  when: string,
  isDue: boolean,
): void {
  f.equal(`${when}: a poll`, program.poll(toRead(timer), inTime(Clock.MONOTONIC, 0)), 0)
  f.equal(`${when}: the answer`, program.heard, isDue ? "1 in" : "2 time")
}
/** Just before and just after each of the first two times of a timer. The clock stands meanwhile, and goes on only when it is set. */
function comesTwice(f: Findings, program: EventProgram, timer: number): void {
  f.equal("set", program.setTime(timer, inMs(LONG_MS, LONG_MS)), 0)
  const epoll = hearsChanges(f, program, timer)
  for (const time of [1, 2]) {
    setShared(performance.timeOrigin + time * LONG_MS - 1)
    looks(f, program, timer, `just before time ${time}`, false)
    tells(f, program, epoll, `just before time ${time}`, "")
    setShared(performance.timeOrigin + time * LONG_MS + 1)
    tells(f, program, epoll, `time ${time}`, "0 in")
    for (const when of ["once", "twice"]) looks(f, program, timer, `time ${time}, ${when}`, true)
    f.equal("it counts it too", program.take(timer), 1n)
    looks(f, program, timer, `after read ${time}`, false)
  }
}

/** One has heard of the timer and sleeps, and then another one makes the `act`. Of the next time it has to hear again. */
const sleepsOn =
  (isBetween: boolean, act: (other: EventProgram, timer: number) => unknown): Case =>
  (f) => {
    const [h, program, other] = programOf()
    const timer = program.timerfd(Clock.MONOTONIC)!
    const epoll = hearsChanges(f, program, timer, isBetween)
    const want = `${isBetween ? 1 : timer} in`
    f.equal("set", program.setTime(timer, inMs(1, LONG_MS), TimerFlag.ABSTIME), 0)
    tells(f, program, epoll, "the first time", want)
    let left = 0
    const waits = onWaits(program, () => void act(other, timer), {
      unheard: () => {
        left = h.task.deadline - performance.now()
        comesDue(h, timer)
      },
    })
    f.equal("a wait", program.wait(epoll, -1), 0)
    f.equal("times that it slept", waits(), 2)
    f.isTrue(`it looks again in ${left} ms`, left > 0 && left <= LONG_MS)
    f.equal("the next time", program.told, want)
    isGood(f, h)
  }

/** An epoll with something that can be read and stays as it is, and one around it that has told that. */
function toldBefore(f: Findings): {
  readonly h: Hand
  readonly program: EventProgram
  readonly other: EventProgram
  readonly inner: number
  readonly outer: number
} {
  const [h, program, other] = programOf()
  const [event, inner, outer] = [program.eventfd(1)!, program.epoll()!, program.epoll()!]
  f.equal("watch the number", program.watch(inner, event), 0)
  f.equal("watch the epoll", program.watch(outer, inner, Ready.In | EDGE), 0)
  tells(f, program, outer, "what was there before", `${inner} in`)
  return { h, program, other, inner, outer }
}
/** What a watch can ask for, and whether something to read is news for it. */
const ASKED = [
  ["nothing", 0, false],
  ["room", Ready.Out, false],
  ["something to read", Ready.In, true],
] as const
/**
 * Somebody sleeps in the wait for the outer epoll while the inner one gets a timer. Then that comes due, and they wake up and look.
 * They hear of it only when the inner one has asked for it.
 */
const comesDueAround =
  (isHeard: boolean, act: (program: EventProgram, inner: number, timer: number) => void): Case =>
  (f) => {
    const { h, program, other, inner, outer } = toldBefore(f)
    const timer = program.timerfd(Clock.MONOTONIC)!
    f.equal("set", program.setTime(timer, inMs(LONG_MS)), 0)
    const waits = onWaits(other, () => act(program, inner, timer), {
      unheard: () => comesDue(h, timer),
    })
    f.equal("the wait", other.wait(outer, -1), isHeard ? 0 : undefined)
    f.equal("times that it slept", waits(), isHeard ? 2 : 3)
    isGood(f, h)
  }

const REFUSALS = "a timer that is set wrongly is refused before anybody looks for it"
const cases: Readonly<Record<string, Case>> = {
  "what a watch didn't ask for is no news around its epoll, but the end is"(f) {
    for (const [asked, events, isNews] of ASKED) {
      const { h, program, inner, outer } = toldBefore(f)
      const [from, to] = newEnds(program, Kind.PIPE)
      f.equal("watch", program.watch(inner, from, events), 0)
      program.list([BUFFER, 1])
      f.equal("write", program.write(to), 0)
      tells(f, program, outer, `a byte, asked for ${asked}`, isNews ? `${inner} in` : "")
      f.equal("close", program.close(to), 0)
      tells(f, program, outer, `the end, asked for ${asked}`, `${inner} in`)
      isGood(f, h)
    }
  },
  "a timer comes due for a watch that didn't ask for it"(f) {
    for (const [asked, events, isNews] of ASKED) {
      const { h, program, inner, outer } = toldBefore(f)
      const timer = program.timerfd(Clock.MONOTONIC)!
      f.equal("watch", program.watch(inner, timer, events), 0)
      f.equal("set", program.setTime(timer, inMs(LONG_MS)), 0)
      comesDue(h, timer)
      looks(f, program, timer, asked, true)
      tells(f, program, outer, `asked for ${asked}`, isNews ? `${inner} in` : "")
      isGood(f, h)
    }
  },
  "an epoll comes into a wait with a timer that it didn't ask for": comesDueAround(
    false,
    (program, inner, timer) => {
      const deaf = program.epoll()!
      program.watch(deaf, timer, 0)
      program.watch(inner, deaf)
    },
  ),
  "a timer comes into a wait, and then nobody asks for it any more": comesDueAround(
    false,
    (program, inner, timer) => {
      program.watch(inner, timer)
      program.control(inner, Ctl.MOD, timer, 0)
    },
  ),
  "a timer comes into a wait": comesDueAround(true, (program, inner, timer) => {
    program.watch(inner, timer)
  }),
  "a timer that nobody reads"(f) {
    const [h, program] = programOf()
    const timer = program.timerfd(Clock.MONOTONIC)!
    const epoll = hearsChanges(f, program, timer)
    f.equal("set", program.setTime(timer, ALWAYS, TimerFlag.ABSTIME), 0)
    tells(f, program, epoll, "the first time", "0 in")
    f.isTrue("it came more than once", Number(program.take(timer)) > 1)
    tells(f, program, epoll, "after a read", "0 in")
    f.equal("look", program.look(timer), 0)
    tells(f, program, epoll, "after a look", "0 in")
    f.equal("set it anew", program.setTime(timer, ALWAYS, TimerFlag.ABSTIME), 0)
    tells(f, program, epoll, "a new time", "0 in")
    f.equal("set it to later", program.setTime(timer, inMs(LONG_MS)), 0)
    tells(f, program, epoll, "one that comes later", "")
    comesDue(h, timer)
    f.equal("a look comes first", program.look(timer), 0)
    tells(f, program, epoll, "it still tells", "0 in")
    f.equal("only once", program.take(timer), 1n)
    isGood(f, h)
  },
  "a timer that has told its time to somebody whose clock is ahead"(f) {
    const [h, program] = programOf()
    const timer = program.timerfd(Clock.MONOTONIC, Flag.NONBLOCK)!
    const epoll = hearsChanges(f, program, timer)
    f.equal("set", program.setTime(timer, inMs(LONG_MS, LONG_MS)), 0)
    comesDue(h, timer)
    tells(f, program, epoll, "its time", "0 in")
    comesDue(h, timer, sharedNow() + LONG_MS / 2)
    f.equal("take it", program.take(timer), 1n)
    f.equal("take another one", program.take(timer), Errno.AGAIN)
    isGood(f, h)
  },
  "a sleeper hears of the next time when another thread has read the timer": sleepsOn(
    false,
    (other, timer) => other.take(timer),
  ),
  "a sleeper hears of the next time when another thread has looked at the timer": sleepsOn(
    false,
    (other, timer) => other.look(timer),
  ),
  "a sleeper hears of the next time with an epoll between": sleepsOn(true, (other, timer) =>
    other.take(timer),
  ),
  "a new time of a timer is no news of an epoll that has others"(f) {
    const [h, program] = programOf()
    const [timer, event] = [program.timerfd(Clock.MONOTONIC)!, program.eventfd(1)!]
    const epoll = hearsChanges(f, program, timer, true)
    f.equal("watch another one", program.watch(2, event), 0)
    tells(f, program, epoll, "its news", "2 in")
    f.equal("set", program.setTime(timer, inMs(LONG_MS)), 0)
    tells(f, program, epoll, "nothing new", "")
    isGood(f, h)
  },
  "a timer that has been told is due until somebody reads it"(f) {
    const [h, program] = programOf()
    const timer = program.timerfd(Clock.MONOTONIC)!
    try {
      everyLook(0, () => comesTwice(f, program, timer))
    } finally {
      setShared(performance.timeOrigin)
    }
    // It counts only as many as there is room for, whether somebody has been told or not. A read gets the others too.
    const epoll = hearsChanges(f, program, timer)
    for (const isTold of [false, true]) {
      const often = { first: BigInt(LONG_MS) * 10n ** 6n, period: 1n }
      f.equal("set", program.setTime(timer, often), 0)
      comesDue(h, timer)
      if (isTold) tells(f, program, epoll, "it came very often", "0 in")
      looks(f, program, timer, "it came very often", true)
      f.isTrue("it lost some", (program.take(timer) as bigint) > 2n ** 32n)
    }
    isGood(f, h)
  },
  "how far a timer counts"(f) {
    const [h, program] = programOf()
    const timer = program.timerfd(Clock.REALTIME)!
    const second = 10n ** 9n
    const sets = (ago: number): void => {
      const first = BigInt(Math.floor(wallNow() / 1000) - ago) * second
      f.equal("set", program.setTime(timer, { first, period: 1n }, TimerFlag.ABSTIME), 0)
    }
    const countsAll = (when: string): void =>
      f.isTrue(`more than 32 bits hold ${when}`, (program.take(timer) as bigint) > 2n ** 32n)
    sets(10)
    countsAll("at once")
    const epoll = hearsChanges(f, program, timer)
    sets(10)
    tells(f, program, epoll, "an epoll asks", "0 in")
    countsAll("after that")
    sets(10)
    tells(f, program, epoll, "before a look", "0 in")
    for (const when of ["look", "look again"]) f.equal(when, program.look(timer), 0)
    tells(f, program, epoll, "after two looks", "0 in")
    countsAll("after them")
    tells(f, program, epoll, "after the read", "0 in")
    // The first look can note what has come by then, and the second one can't.
    sets(0)
    f.equal("look early", program.look(timer), 0)
    comesDue(h, timer)
    f.equal("look late", program.look(timer), 0)
    countsAll("after an early look and a late one")
    isGood(f, h)
  },
  [REFUSALS](f) {
    const [h, program] = programOf()
    const second = 10n ** 9n
    f.equal("a flag", program.setTime(NO_SUCH_FD, inMs(1), 64), -Errno.INVAL)
    f.equal("a time", program.setTime(NO_SUCH_FD, { first: -second, period: 0n }), -Errno.INVAL)
    f.equal("a period", program.setTime(NO_SUCH_FD, { first: 1n, period: -second }), -Errno.INVAL)
    f.equal("nothing", program.setTime(NO_SUCH_FD, inMs(1)), -Errno.BADF)
    isGood(f, h)
  },
  "a signal that somebody sends"(f) {
    const [h, program, other] = programOf()
    const { kernel } = h.world
    for (const { slot } of [h.task, other.by!])
      h.world.signals.changeMask(slot, MaskChange.Block, (1 << Signal.INT) | (1 << Signal.HUP))
    const fd = program.signalfd(-1, setOf(Signal.INT), Flag.NONBLOCK)!
    const [epoll, outer] = [hearsChanges(f, program, fd), hearsChanges(f, program, fd, true)]
    const sends = (signal: Signal): void => f.equal("send", kill(h, h.task.pid, signal), 0)
    const both = (what: string, isTold: boolean): void => {
      tells(f, program, epoll, what, isTold ? `${fd} in` : "")
      tells(f, program, outer, `${what}, with an epoll between`, isTold ? "2 in" : "")
    }
    both("nothing", false)
    sends(Signal.INT)
    both("a signal", true)
    sends(Signal.INT)
    both("the same while it waits", false)
    sends(Signal.HUP)
    both("one that it doesn't read", false)
    f.equal("take it", program.takeSignals(fd), "2 0 0 0")
    both("it is taken", false)
    sends(Signal.INT)
    both("the next", true)
    f.equal("take it", program.takeSignals(fd), "2 0 0 0")
    // The host of a program can send one for it.
    f.equal("send", h.world.signals.kill(h.task.pid, Signal.INT, h.task.home), 0)
    both("one that the host sends", true)
    f.equal("take it", program.takeSignals(fd), "2 0 0 0")
    // Its threads leave for a program that holds the signal back.
    const row = PROC_BASE + h.task.home * P.WORDS
    kernel.words[row + P.AfterMask] = 1 << Signal.INT
    kernel.words[row + P.After] = Job.Exec
    f.equal("send", h.world.signals.kill(h.task.pid, Signal.INT, h.task.home), 0)
    kernel.words[row + P.After] = Job.None
    both("one for its next program", true)
    f.equal("take it", program.takeSignals(fd), "2 0 0 0")
    for (const waited of [epoll, outer]) {
      const waits = onWaits(program, () => sends(Signal.INT))
      f.equal("a wait", program.wait(waited, -1), 0)
      f.equal("times that it slept", waits(), 1)
      f.equal("what ends it", program.told, waited === epoll ? `${fd} in` : "2 in")
      f.equal("take it", program.takeSignals(fd), "2 0 0 0")
    }
    isGood(f, h)
  },
  "each signalfd hears of a signal, also when one before it is closed"(f) {
    const [h, program, other] = programOf()
    for (const { slot } of [h.task, other.by!])
      h.world.signals.changeMask(slot, MaskChange.Block, 1 << Signal.INT)
    const makes = (): number => program.signalfd(-1, setOf(Signal.INT), Flag.NONBLOCK)!
    const files = [makes(), makes(), makes()]
    const epolls = files.map((fd) => hearsChanges(f, program, fd))
    f.equal("close the second", program.close(files[1]!), 0)
    f.equal("send", kill(h, h.task.pid, Signal.INT), 0)
    for (const index of [0, 2])
      tells(f, program, epolls[index]!, `file ${index}`, `${files[index]} in`)
    f.equal("take it", program.takeSignals(files[2]!), "2 0 0 0")
    const again = makes()
    const epoll = hearsChanges(f, program, again)
    f.equal("send", kill(h, h.task.pid, Signal.INT), 0)
    tells(f, program, epoll, "one in the place of the second", `${again} in`)
    tells(f, program, epolls[2]!, "the last one", `${files[2]} in`)
    isGood(f, h)
  },
  "news of three files come in their order, whatever becomes of the middle one"(f) {
    const [h, program, other] = programOf()
    for (const { slot } of [h.task, other.by!])
      h.world.signals.changeMask(slot, MaskChange.Block, 1 << Signal.INT)
    const number = program.eventfd(0, Flag.NONBLOCK)!
    const signals = program.signalfd(-1, setOf(Signal.INT), Flag.NONBLOCK)!
    f.equal("a pipe", program.pipe(), 0)
    const [reads, writes] = [2, 3]
    const epoll = program.epoll()!
    // Not the order in which they come.
    for (const fd of [reads, signals, number])
      f.equal(`watch ${fd}`, program.watch(epoll, fd, Ready.In | EDGE), 0)
    const send = (): void => f.equal("send", kill(h, h.task.pid, Signal.INT), 0)
    const comes = (): void => {
      f.equal("add", program.add(number, 1n), 0)
      send()
      program.list([BUFFER, 1])
      f.equal("write", program.write(writes), 0)
    }
    const takes = (): void => {
      f.equal("the number", program.take(number), 1n)
      f.equal("the signal", program.takeSignals(signals), "2 0 0 0")
      program.list([BUFFER, 1])
      f.equal("the byte", program.read(reads), 0)
    }
    const asks = (events: number): void =>
      f.equal("ask anew", program.control(epoll, Ctl.MOD, signals, events | EDGE), 0)
    comes()
    tells(f, program, epoll, "all three", "0 in, 1 in, 2 in")
    takes()
    comes()
    asks(Ready.Out)
    tells(f, program, epoll, "nobody asks for the second", "0 in, 2 in")
    asks(Ready.In)
    tells(f, program, epoll, "somebody asks again", "1 in")
    takes()
    comes()
    f.equal("close the second", program.close(signals), 0)
    tells(f, program, epoll, "without the second", "0 in, 2 in")
    f.equal("another one in its place", program.signalfd(-1, setOf(Signal.INT)), signals)
    f.equal("take it", program.takeSignals(signals), "2 0 0 0")
    send()
    tells(f, program, epoll, "nobody watches that one", "")
    isGood(f, h)
  },
  "a 0 that is added to a number"(f) {
    const [h, program] = programOf()
    const event = program.eventfd(0)!
    const [epoll, room] = [hearsChanges(f, program, event), program.epoll()!]
    f.equal("watch", program.watch(room, event, Ready.Out | EDGE), 0)
    tells(f, program, room, "there is room", "0 out")
    f.equal("add nothing to nothing", program.add(event, 0n), 0)
    tells(f, program, epoll, "nothing", "")
    f.equal("add", program.add(event, 1n), 0)
    tells(f, program, epoll, "a number", "0 in")
    f.equal("add nothing", program.add(event, 0n), 0)
    tells(f, program, epoll, "that is news too", "0 in")
    tells(f, program, room, "but not of room", "")
    f.equal("the number", program.take(event), 1n)
    isGood(f, h)
  },
  "a pipe that is filled and read again and again, for an epoll around one that hears all news"(f) {
    for (const kind of KINDS) {
      const [h, program] = programOf()
      const [from, to] = newEnds(program, kind)
      const [inner, outer] = [program.epoll()!, program.epoll()!]
      f.equal("watch the end", program.watch(inner, to, Ready.Out), 0)
      f.equal("watch the epoll", program.watch(outer, inner, Ready.In | EDGE), 0)
      tells(f, program, outer, `${kind}: room at first`, `${inner} in`)
      program.list([BUFFER, STEP])
      for (const isAsked of [true, false, true]) {
        const when = `${kind}, the inner one is ${isAsked ? "" : "not "}asked`
        if (isAsked) f.equal(when, program.wait(inner, 0), 0)
        if (isAsked) f.equal(`${when}: the events`, program.told, `${to} out`)
        for (let bytes = 0; bytes < BLOCK_BYTES; bytes += STEP)
          f.equal("write", program.write(to), 0)
        tells(f, program, outer, `${when}: it is full`, "")
        f.equal("read", program.read(from), 0)
        tells(f, program, outer, `${when}: room again`, `${inner} in`)
        for (let bytes = STEP; bytes < BLOCK_BYTES; bytes += STEP)
          f.equal("read on", program.read(from), 0)
        tells(f, program, outer, `${when}: more room`, "")
      }
      isGood(f, h)
    }
  },
  "a writer again, while bytes are left"(f) {
    const [h, program] = programOf()
    h.addProc()
    makeFifo(h.world)
    f.equal("a pipe", program.pipe(), 0)
    const [reads, writes] = [0, 1]
    const fifo = openAs(h, FIFO, Rights.READ, FdFlag.NONBLOCK)
    for (const [fd, path, first] of [
      [reads, `/proc/self/fd/${reads}`, writes],
      [fifo, FIFO, openAs(h, FIFO, Rights.WRITE)],
    ] as const) {
      const epoll = hearsChanges(f, program, fd)
      const [some, over] = [`${fd} in`, `${fd} in+hup`]
      program.list([BUFFER, 1])
      f.equal("write", program.write(first), 0)
      tells(f, program, epoll, `${path}: a byte`, some)
      f.equal("close", program.close(first), 0)
      tells(f, program, epoll, `${path}: no writer is left`, over)
      const writer = openAs(h, path, Rights.WRITE)
      tells(f, program, epoll, `${path}: one comes`, some)
      const second = openAs(h, path, Rights.WRITE)
      tells(f, program, epoll, `${path}: and another one`, "")
      f.equal("read", program.read(fd), 0)
      for (const each of [writer, second]) f.equal("close", program.close(each), 0)
      tells(f, program, epoll, `${path}: they go`, `${fd} hup`)
      f.isTrue("one comes when all is read", openAs(h, path, Rights.WRITE) > 0)
      tells(f, program, epoll, `${path}: there is nothing`, "")
    }
    isGood(f, h)
  },
}

stopClock()
const core = coreNamed(process.env.LAB_CORE)
await chooseCore(core, coreFile)
await runCases(cases, () => false)
