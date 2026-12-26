/**
 * What a timer, a `signalfd`, an `eventfd` and a pipe tell an `epoll` that wants to hear only of changes, and how far a timer counts.
 * The order is that of Linux. The core in TypeScript stays as it is, so most of this is only in Rust.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/only-changes.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, FdFlag } from "../../../kernel/abi/wire.ts"
import { MaskChange, Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Access, Job, PROC_BASE } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { Flag, TimerFlag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { Timer, TIMER_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { sharedNow, wallNow } from "../../../store/clock.ts"
import { Errno, F, P, Signal } from "../core.ts"
import { stopClock } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EDGE, EventProgram, inMs, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { BUFFER } from "./program.ts"
import { kill, openAs, Rights } from "./programs.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const LONG_MS = 100_000
const NO_SUCH_FD = 40
/** Its time comes with each look at the clock. */
const ALWAYS = { first: 1n, period: 1n }

function programOf(): readonly [h: Hand, program: EventProgram, other: EventProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  const other = new EventProgram(h)
  other.by = secondThread(h)
  h.task.threaded = true
  return [h, new EventProgram(h), other]
}
function isGood(f: Findings, h: Hand): void {
  f.isWhole(h)
  f.equal("the rows of epoll", eventsOf(h.world).epolls.audit().join("; "), "")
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
const LONG_AGO = 1
/** The time of a timer comes while others sleep, and nobody has looked since. */
function comesDue({ world: { kernel }, task }: Hand, timer: number, at = LONG_AGO): void {
  const row = TIMER_BASE + kernel.fileWord(kernel.file(task.home, timer), F.Target) * Timer.WORDS
  new Float64Array(kernel.memory)[(row + Timer.Due) / 2] = at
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

const REFUSALS = "a timer that is set wrongly is refused before anybody looks for it"
const cases: Readonly<Record<string, Case>> = {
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
  "the core in TypeScript takes a timer for due that has been told"(f) {
    const [h, program] = programOf()
    const timer = program.timerfd(Clock.MONOTONIC)!
    const file = h.world.kernel.file(h.task.home, timer)
    const isDue = (): boolean => {
      // It looks at the clock once for each time that somebody asks.
      h.world.kernel.asking++
      return eventsOf(h.world).timers.readiness(file, Access.Read) === (Ready.In as number)
    }
    f.equal("set", program.setTime(timer, inMs(LONG_MS, LONG_MS)), 0)
    comesDue(h, timer, sharedNow())
    tells(f, program, hearsChanges(f, program, timer), "the first time", "0 in")
    f.isTrue("it is not due there", isDue())
    f.equal("it counts it too", program.take(timer), 1n)
    f.isTrue("it is due after a read", !isDue())
    // When there is no room for the count it leaves everything as it is, whether Rust has told somebody or not.
    const epoll = hearsChanges(f, program, timer)
    for (const isTold of [false, true]) {
      const often = { first: BigInt(LONG_MS) * 10n ** 6n, period: 1n }
      f.equal("set", program.setTime(timer, often), 0)
      comesDue(h, timer)
      if (isTold) tells(f, program, epoll, "it came very often", "0 in")
      f.isTrue("it is not due there", isDue())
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
      kernel.changeMask(slot, MaskChange.Block, (1 << Signal.INT) | (1 << Signal.HUP))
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
    // The calls of older programs begin in TypeScript.
    f.equal("send", kernel.kill(h.task.pid, Signal.INT, h.task.home), 0)
    both("one of an older program", true)
    f.equal("take it", program.takeSignals(fd), "2 0 0 0")
    // Its threads leave for a program that holds the signal back.
    const row = PROC_BASE + h.task.home * P.WORDS
    kernel.words[row + P.AfterMask] = 1 << Signal.INT
    kernel.words[row + P.After] = Job.Exec
    f.equal("send", kernel.kill(h.task.pid, Signal.INT, h.task.home), 0)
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
      h.world.kernel.changeMask(slot, MaskChange.Block, 1 << Signal.INT)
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
await runCases(cases, () => core === Core.TYPESCRIPT)
