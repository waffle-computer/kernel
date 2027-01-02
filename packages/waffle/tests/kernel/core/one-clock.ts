/**
 * The clock that nobody can set, for programs in two Workers whose own clocks are apart: nobody reads a time from before one that
 * somebody has read already, and no wait ends before its time. The wall clock goes on as if the other Worker weren't there.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/one-clock.ts [CASE...]`.
 */
import { still } from "./still-date.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock, Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { CommandReader } from "../../../kernel/tables/commands.ts"
import { Flag, TimerFlag } from "../../../kernel/tables/events.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { setShared, toShared } from "../../../store/clock.ts"
import { forkChild } from "../processes.ts"
import { coreNamed } from "./builds.ts"
import { EventProgram, inMs, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, onWaits, runCases } from "./findings.ts"
import { type Asked, atMoment, inTime, toRead } from "./polling.ts"
import { Asleep, PROGRAM_PAGES, threadsMemory } from "./program.ts"
import { chooseCore } from "./version.ts"

/** Real clocks are apart by some microseconds. Here it is so much that no rounding can hide it. */
const APART_MS = 60_000
const WAIT_MS = 5000
const SHORT_MS = 5
const INTERRUPT_MS = 2
const RAN = 1
/** More than a short wait takes, for each look at the clock. */
const STEP_MS = 6
const NS_PER_MS = 1e6
const MS_PER_SECOND = 1000
/** What a double of today's date leaves out, and what a wait adds for that. */
const ROUNDING_MS = 0.001
/** `Date.now` leaves out the rest of a millisecond, and the wall clock allows for one that is wrong by one more. */
const DATE_MS = 2
const WORD = 64

/** Time stands still but for what a test adds to it, and for `step` with each look at it. */
const time = { at: Math.ceil(still.now()), step: 0 }
still.now = () => (time.at += time.step)

/** A Worker with a program of its own. `aheadMs` is how much later its clock is than it should be. */
interface Reader {
  readonly program: EventProgram
  readonly aheadMs: number
}
let aheadNow = 0
function go(aheadMs: number): void {
  aheadNow = aheadMs
  setShared(performance.timeOrigin + aheadMs)
}
/** One thread runs all Workers of a test, so it changes its clock whenever another one goes on. */
function within<T>({ program, aheadMs }: Reader, act: (program: EventProgram) => T): T {
  const before = aheadNow
  go(aheadMs)
  try {
    return act(program)
  } finally {
    go(before)
  }
}
const read = (reader: Reader, clock = Clock.MONOTONIC): number =>
  within(reader, (program) => Number(program.clock(clock)) / NS_PER_MS)

interface Two {
  readonly ahead: Reader
  readonly behind: Reader
}
/** Only a program whose threads share its memory can wait for a word of it. */
const programOf = (h: Hand): EventProgram =>
  new EventProgram(h, PROGRAM_PAGES, threadsMemory(PROGRAM_PAGES))
function twoWorkers(): Two {
  const [h, other] = [new Hand(false), new Hand(false)]
  other.with(h.other)
  h.other.seat.proc = h.world.tasks[1]!
  return {
    ahead: { program: programOf(other), aheadMs: APART_MS },
    behind: { program: programOf(h), aheadMs: 0 },
  }
}

type Call = (program: EventProgram) => number | bigint | undefined
/** Until when a call sleeps, on the clock that all share. It is woken `wakes` times before that, and `act` runs each time. */
function endOfWait(reader: Reader, call: Call, wakes = 0, act?: () => void): number {
  return within(reader, (program) => {
    let until = 0
    let left = wakes
    program.onPark = () => {
      until = toShared(program.h.task.deadline)
      if (left-- === 0) throw new Asleep("it waits")
      act?.()
    }
    const answer = call(program)
    if (answer !== undefined) throw new Error(`it did not wait: ${answer}`)
    return until
  })
}
/** The call sleeps as in a Worker, until the moment that it said, and answers then. */
function waitsOut(reader: Reader, call: Call): void {
  within(reader, (program) => {
    program.onPark = () => {
      const left = program.h.task.deadline - performance.now()
      if (left === Infinity) throw new Asleep("nobody wakes it")
      time.at += Math.max(0, left)
    }
    if (call(program) === undefined) throw new Error("it did not end")
  })
}
/** Everything that a program can do for a while. */
const WAITS: Readonly<Record<string, (program: EventProgram, ms: number) => number | undefined>> = {
  "a sleep": (program, ms) => program.sleep(Clock.MONOTONIC, ms, true),
  "a sleep on the wall clock": (program, ms) => program.sleep(Clock.REALTIME, ms, true),
  "a poll": (program, ms) => program.poll(...fromPipe(program), inTime(Clock.MONOTONIC, ms)),
  "a poll on the wall clock": (program, ms) =>
    program.poll(...fromPipe(program), inTime(Clock.REALTIME, ms)),
  "an epoll": (program, ms) => program.wait(program.epoll()!, ms),
  "a wait for a signal": (program, ms) => program.sigtimedwait(setOf(1), ms),
  "a wait for a word": (program, ms) => program.waitAt(WORD, 0, BigInt(ms * NS_PER_MS)),
}
/** A pipe that nobody writes to, for a poll that has more to wait for than time. */
function fromPipe(program: EventProgram): readonly Asked[] {
  program.pipe()
  return [toRead(0)]
}
function timerOn(program: EventProgram, clock: Clock, flags = 0): number {
  const timer = program.timerfd(clock, flags)
  if (timer === undefined) throw new Error("no timer")
  return timer
}
/** A timer of the wall clock for this moment, which is due in whole milliseconds. */
function wallTimer(program: EventProgram, ms: number, flags = 0): number {
  const timer = timerOn(program, Clock.REALTIME, flags)
  program.setTime(timer, inMs(ms), TimerFlag.ABSTIME)
  return timer
}
/** Everything that a program can do until a moment of the wall clock. */
const MOMENTS: Readonly<Record<string, (program: EventProgram, ms: number) => ReturnType<Call>>> = {
  "a sleep": (program, ms) => program.sleep(Clock.REALTIME, ms, false),
  "a poll": (program, ms) => program.poll(atMoment(Clock.REALTIME, ms)),
  "a poll with a time limit": (program, ms) =>
    program.poll(
      ...fromPipe(program),
      inTime(Clock.MONOTONIC, 2 * APART_MS),
      atMoment(Clock.REALTIME, ms),
    ),
  "a read of a timer": (program, ms) => program.take(wallTimer(program, ms)),
  "a poll of a timer": (program, ms) => program.poll(toRead(wallTimer(program, ms))),
  "an epoll of a timer": (program, ms) => {
    const [epoll, timer] = [program.epoll()!, wallTimer(program, ms)]
    program.watch(epoll, timer)
    return program.wait(epoll, 2 * APART_MS)
  },
}
function isBetween(f: Findings, what: string, value: number, least: number, most: number): void {
  const isRight = value >= least - ROUNDING_MS && value <= most + ROUNDING_MS
  f.isTrue(`${what}: ${value - least} ms after the least, of ${most - least}`, isRight)
}

const cases: Readonly<Record<string, Case>> = {
  "nobody reads a time from before one that another Worker has read"(f) {
    const { ahead, behind } = twoWorkers()
    let last = 0
    for (const reader of [behind, ahead, behind, behind, ahead, behind]) {
      const now = read(reader)
      f.isTrue(`${last - now} ms before the last one`, now >= last)
      last = now
      time.at++
    }
  },
  "nor one from before the time at which a timer was due"(f) {
    const { ahead, behind } = twoWorkers()
    const due = Math.ceil(read(behind)) + APART_MS / 2
    const fired = within(ahead, (program) => {
      const timer = timerOn(program, Clock.MONOTONIC)
      program.setTime(timer, inMs(due), TimerFlag.ABSTIME)
      return program.take(timer)
    })
    f.equal("how often it was due", fired, 1n)
    f.isTrue("the time is from before that", read(behind) >= due)
  },
  "nor does a process begin before what its parent has read"(f) {
    const { ahead, behind } = twoWorkers()
    const before = read(ahead)
    const { kernel } = behind.program.h.world
    const child = within(behind, () => forkChild(kernel, behind.program.h.task.slot))
    const began = new CommandReader(kernel.words, kernel.at.processes).beganAt(child)
    isBetween(f, "its beginning", began, before, before)
  },
  "the wall clock says the same as before"(f) {
    const { ahead, behind } = twoWorkers()
    read(ahead)
    for (const reader of [behind, ahead, behind])
      isBetween(f, "it", read(reader, Clock.REALTIME), time.at - DATE_MS, time.at + DATE_MS)
  },
  "a wait counts from the last time that anybody has read"(f) {
    for (const [name, wait] of Object.entries(WAITS)) {
      const { ahead, behind } = twoWorkers()
      const before = read(ahead)
      const until = endOfWait(behind, (program) => wait(program, WAIT_MS))
      isBetween(f, name, until, before + WAIT_MS, before + WAIT_MS)
    }
  },
  "and so does an alarm"(f) {
    const { ahead, behind } = twoWorkers()
    const before = read(ahead)
    const rings = within(behind, (program) => {
      program.alarm(WAIT_MS / MS_PER_SECOND)
      return toShared(program.h.task.alarm)
    })
    isBetween(f, "when it rings", rings, before + WAIT_MS, before + WAIT_MS)
  },
  "a wait counts from the Worker's own clock when nobody is ahead"(f) {
    for (const [name, wait] of Object.entries(WAITS)) {
      const { behind } = twoWorkers()
      const before = read(behind)
      const until = endOfWait(behind, (program) => wait(program, WAIT_MS))
      isBetween(f, name, until, before + WAIT_MS, before + WAIT_MS)
    }
  },
  "a clock that is ahead ends no wait that has begun"(f) {
    for (const [name, wait] of Object.entries(WAITS)) {
      const { ahead, behind } = twoWorkers()
      const before = read(behind)
      const call: Call = (program) => wait(program, WAIT_MS)
      const until = endOfWait(behind, call, 2, () => void read(ahead))
      isBetween(f, name, until, before + WAIT_MS, before + WAIT_MS)
    }
  },
  "after a wait a program reads that its time has gone by"(f) {
    for (const step of [0, STEP_MS])
      for (const [name, wait] of Object.entries(WAITS)) {
        const { ahead, behind } = twoWorkers()
        const before = read(ahead)
        time.step = step
        waitsOut(behind, (program) => wait(program, SHORT_MS))
        time.step = 0
        const passed = read(behind) - before
        f.isTrue(
          `${name}, ${step} ms for each look: ${passed} ms`,
          passed >= SHORT_MS - ROUNDING_MS,
        )
      }
  },
  "an interrupted nanosleep lasts the full time when the program sleeps for the rest"(f) {
    // nanosleep uses a relative clock_nanosleep on REALTIME.
    for (const clock of [Clock.REALTIME, Clock.MONOTONIC]) {
      const { ahead, behind } = twoWorkers()
      const { program } = behind
      const { world, task } = program.h
      world.by.setSignal(task, Signal.INT, SignalMode.HANDLE)
      program.place.seat.dispatch = () =>
        world.signals.claimSignal(task.slot) === Signal.INT ? RAN : 0
      read(ahead)
      const before = read(behind)
      onWaits(program, () => {
        time.at += INTERRUPT_MS
        read(ahead)
        world.signals.kill(task.pid, Signal.INT)
        // Each look costs a millisecond here, but the other Worker is still far ahead.
        time.step = 1
      })
      const answer = within(behind, (p) => p.sleep(clock, SHORT_MS, true))
      time.step = 0
      f.equal("interrupted", answer, -Errno.INTR)
      const { left } = program
      f.equal("milliseconds left", left, SHORT_MS - INTERRUPT_MS)
      if (left === undefined) continue
      waitsOut(behind, (p) => {
        const result = p.sleep(clock, left, true)
        f.equal("continued sleep", result, 0)
        return result
      })
      const passed = read(behind) - before
      f.isTrue(`slept only ${passed} ms on clock ${clock}`, passed >= SHORT_MS)
    }
  },
  "no time at all is over at once"(f) {
    for (const [name, wait] of Object.entries(WAITS)) {
      const { ahead, behind } = twoWorkers()
      read(ahead)
      const answer = within(behind, (program) => wait(program, 0))
      f.isTrue(`${name} waits`, answer !== undefined)
    }
  },
  "a moment of the wall clock comes when that clock says so"(f) {
    for (const isAhead of [false, true])
      for (const [name, wait] of Object.entries(MOMENTS)) {
        const { ahead, behind } = twoWorkers()
        if (isAhead) read(ahead)
        const due = Math.ceil(read(behind, Clock.REALTIME)) + WAIT_MS
        const call: Call = (program) => wait(program, due)
        const until = endOfWait(behind, call, 2, () => void read(ahead))
        isBetween(f, `${name}, ${isAhead}`, until, due - DATE_MS, due + DATE_MS)
      }
  },
  "a timer for such a moment says how long that still takes"(f) {
    const { ahead, behind } = twoWorkers()
    const due = Math.ceil(read(behind, Clock.REALTIME)) + WAIT_MS
    const timer = within(behind, (program) => wallTimer(program, due, Flag.NONBLOCK))
    const take = (): unknown => within(behind, (program) => program.take(timer))
    read(ahead)
    within(behind, (program) => program.look(timer))
    const left = Number(behind.program.times.first) / NS_PER_MS
    isBetween(f, "what is left", left, WAIT_MS - DATE_MS, WAIT_MS + DATE_MS)
    f.equal("before that", take(), Errno.AGAIN)
    time.at += WAIT_MS + DATE_MS
    f.equal("after that", take(), 1n)
  },
  "a timer for a length of time counts from the last time that anybody has read"(f) {
    for (const clock of [Clock.MONOTONIC, Clock.REALTIME]) {
      const { ahead, behind } = twoWorkers()
      const before = read(ahead)
      const timer = within(behind, (program) => {
        const made = timerOn(program, clock, Flag.NONBLOCK)
        program.setTime(made, inMs(WAIT_MS))
        program.look(made)
        return made
      })
      const left = Number(behind.program.times.first) / NS_PER_MS
      isBetween(f, `what is left on ${clock}`, left, WAIT_MS, WAIT_MS)
      const take = (): unknown => within(behind, (program) => program.take(timer))
      time.at += WAIT_MS
      f.equal(`too early on ${clock}`, take(), Errno.AGAIN)
      time.at += APART_MS
      f.equal(`in time on ${clock}`, take(), 1n)
      f.isTrue(`too early by what it reads on ${clock}`, read(behind) - before >= WAIT_MS)
    }
  },
}

await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
