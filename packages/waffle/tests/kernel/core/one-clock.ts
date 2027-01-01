/**
 * The clock that nobody can set, for programs in two Workers whose own clocks are apart: nobody reads a time from before one that
 * somebody has read already, and no wait ends before its time by what others have read.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/one-clock.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock } from "../../../kernel/abi/wire.ts"
import { TimerFlag } from "../../../kernel/tables/events.ts"
import { setShared, toShared } from "../../../store/clock.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { EventProgram, inMs, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { inTime, toRead } from "./polling.ts"
import { Asleep, PROGRAM_PAGES, threadsMemory } from "./program.ts"
import { chooseCore } from "./version.ts"

/** Real clocks are apart by some microseconds. Here it is so much that no computer is too slow to show it. */
const APART_MS = 60_000
const WAIT_MS = 5000
const NS_PER_MS = 1e6
/** What a double of today's date leaves out, and what a wait adds for that. */
const ROUNDING_MS = 0.001
const WORD = 64

/** A Worker with a program of its own. `aheadMs` is how much later its clock is than it should be. */
interface Reader {
  readonly program: EventProgram
  readonly aheadMs: number
}
/** One thread runs all Workers of a test, so it changes its clock whenever another one goes on. */
function within<T>({ program, aheadMs }: Reader, act: (program: EventProgram) => T): T {
  setShared(performance.timeOrigin + aheadMs)
  try {
    return act(program)
  } finally {
    setShared(performance.timeOrigin)
  }
}
const read = (reader: Reader): number =>
  within(reader, (program) => Number(program.clock(Clock.MONOTONIC)) / NS_PER_MS)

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
/** Until when a call would sleep, on the clock that all share. */
function endOfWait(reader: Reader, call: (program: EventProgram) => number | undefined): number {
  return within(reader, (program) => {
    let until = 0
    program.onPark = () => {
      until = toShared(program.h.task.deadline)
      throw new Asleep("it waits")
    }
    const answer = call(program)
    if (answer !== undefined) throw new Error(`it did not wait: ${answer}`)
    return until
  })
}
/** Everything that a program can do for a while. */
const WAITS: Readonly<Record<string, (program: EventProgram) => number | undefined>> = {
  "a sleep": (program) => program.sleep(Clock.MONOTONIC, WAIT_MS, true),
  "a poll": (program) => {
    program.pipe()
    return program.poll(toRead(0), inTime(Clock.MONOTONIC, WAIT_MS))
  },
  "an epoll": (program) => program.wait(program.epoll()!, WAIT_MS),
  "a wait for a signal": (program) => program.sigtimedwait(setOf(1), WAIT_MS),
  "a wait for a word": (program) => program.waitAt(WORD, 0, BigInt(WAIT_MS * NS_PER_MS)),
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
    }
  },
  "nor one from before the time at which a timer was due"(f) {
    const { ahead, behind } = twoWorkers()
    const due = read(behind) + APART_MS / 2
    const fired = within(ahead, (program) => {
      const timer = program.timerfd(Clock.MONOTONIC)!
      program.setTime(timer, inMs(Math.ceil(due)), TimerFlag.ABSTIME)
      return program.take(timer)
    })
    f.equal("how often it was due", fired, 1n)
    f.isTrue("the time is from before that", read(behind) >= due)
  },
  "the clock that somebody can set is left alone"(f) {
    const { ahead, behind } = twoWorkers()
    const told = within(ahead, (program) => program.clock(Clock.REALTIME))
    f.isTrue("it is the same everywhere", within(behind, (p) => p.clock(Clock.REALTIME)) < told)
  },
  "a wait counts from the last time that anybody has read"(f) {
    for (const [name, wait] of Object.entries(WAITS)) {
      const { ahead, behind } = twoWorkers()
      const before = read(ahead)
      const until = endOfWait(behind, wait)
      isBetween(f, name, until, before + WAIT_MS, read(ahead) + WAIT_MS)
    }
  },
  "and from the Worker's own clock when nobody is ahead"(f) {
    for (const [name, wait] of Object.entries(WAITS)) {
      const { behind } = twoWorkers()
      const before = read(behind)
      const until = endOfWait(behind, wait)
      isBetween(f, name, until, before + WAIT_MS, read(behind) + WAIT_MS)
    }
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
