/**
 * Waits that have another signal mask for as long as they last: `ppoll` and `epoll_pwait`.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/masked.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Clock, Signal, SignalMode } from "../../../kernel/abi/wire.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { Errno, P } from "../../../kernel/tables/layout.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { OTHER, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import {
  type Case,
  type Cases,
  type Findings,
  holdsTime,
  isInRust,
  onWaits,
  runCases,
} from "./findings.ts"
import { inTime, toRead } from "./polling.ts"
import { BUFFER, Program } from "./program.ts"
import { childOf } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const RAN_AND_RESTARTS = 1 | 2
const LONG_MS = 100_000
const bitOf = (signal: Signal): bigint => 1n << BigInt(signal - 1)
const [INT, TERM] = [bitOf(Signal.INT), bitOf(Signal.TERM)]

/** A program that waits until the pipe on descriptor 0 has something. */
interface Waiter {
  readonly h: Hand
  readonly program: EventProgram
  /** Waits for so long with this mask, or with the own one. */
  wait(mask: bigint | undefined, ms: number): number | undefined
  /** What the last wait found. */
  found(): string
}
function polls(): Waiter {
  const h = new Hand(false)
  const program = new EventProgram(h)
  program.pipe()
  const wait = (mask: bigint | undefined, ms: number): number | undefined =>
    program.ppoll(mask, toRead(0), inTime(Clock.MONOTONIC, ms))
  return { h, program, wait, found: () => program.heard }
}
function epolls(): Waiter {
  const h = new Hand(false)
  eventsOf(h.world)
  const program = new EventProgram(h)
  program.pipe()
  const epoll = program.epoll()!
  program.watch(epoll, 0)
  const wait = (mask: bigint | undefined, ms: number): number | undefined =>
    program.wait(epoll, ms, 1, mask)
  return { h, program, wait, found: () => program.told }
}
interface Kind {
  make(): Waiter
  /** What it finds in the pipe, and when its time is over. */
  readonly ready: string
  readonly late: string
  /** It looks for signals also when it doesn't wait. On Linux only `ppoll` does. */
  readonly alwaysLooks: boolean
  /** The name by which the core in Rust counts it. */
  readonly counted: string
}
const WAITS: Readonly<Record<string, Kind>> = {
  ppoll: {
    make: polls,
    ready: "1 in",
    late: "2 time",
    alwaysLooks: true,
    counted: "poll_oneoff",
  },
  epoll_pwait: {
    make: epolls,
    ready: "0 in",
    late: "",
    alwaysLooks: false,
    counted: "epoll_pwait",
  },
}

const maskOf = ({ h }: Waiter): number => h.world.kernel.proc(h.task.slot, P.Blocked)
const send = ({ h }: Waiter): void => void h.world.signals.kill(h.task.pid, Signal.INT)
/** Has a handler for SIGINT, which runs `act`. Tells how often it ran. */
function handles({ h, program }: Waiter, act = (): void => {}): () => number {
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
    handled++
    act()
    return RAN_AND_RESTARTS
  }
  return () => handled
}
/** One has come that it would handle, and its dispatcher takes none. */
function leaves(waiter: Waiter): void {
  const { h, program } = waiter
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  program.place.seat.dispatch = () => 0
  program.mask(MaskChange.Block, INT)
  send(waiter)
}
/** The waiter holds SIGINT back, and one has come. */
function holdsOne(waiter: Waiter): () => number {
  const handled = handles(waiter)
  waiter.program.mask(MaskChange.Block, INT)
  send(waiter)
  return handled
}

/**
 * Another Worker takes the lock when `call` asks for the time and has asked `before` times by then, and has it until somebody waits
 * for it. False when the call was over first.
 */
function meetsLock({ h }: Waiter, before: number, call: () => void): boolean {
  const { kernel } = h.world
  const keeper = new LockKeeper(kernel, OTHER)
  const awaitLock = kernel.awaitLock.bind(kernel)
  const now = performance.now.bind(performance)
  let left = before
  let waits = 0
  // The other one is played in this thread, so nobody would end a sleep.
  kernel.mutex.mayPark = false
  kernel.awaitLock = () => {
    waits++
    keeper.drop()
    awaitLock()
  }
  performance.now = () => {
    if (left-- === 0) keeper.take()
    return now()
  }
  try {
    call()
  } finally {
    performance.now = now
    kernel.awaitLock = awaitLock
  }
  if (left >= 0) return false
  if (waits !== 1) throw new Error(`${waits} waits for a lock that was taken once`)
  return true
}
/** Makes a new wait for each time that it asks what time it is, and the lock is taken then. Answers how many those are. */
function atEachTime(make: () => Waiter, run: (waiter: Waiter, call: Meets) => void): number {
  for (let before = 0; ; before++) {
    let isMet = false
    const waiter = make()
    run(waiter, (call) => void (isMet = meetsLock(waiter, before, call)))
    if (!isMet) return before
  }
}
type Meets = (call: () => void) => void
/** Each look at the clock finds that so many milliseconds have gone by since the last one. */
function whileTimeFlies(ms: number, act: () => void): void {
  holdsTime((time) => {
    const { now } = performance
    performance.now = () => {
      time.at += ms
      return now()
    }
    act()
  })
}

function casesOf({ make, ready, late, alwaysLooks, counted }: Kind): Cases {
  const isRight = (f: Findings, { h }: Waiter): void => {
    f.isWhole(h)
    isInRust(f, h, counted)
  }
  return {
    "a handler ends it, and the own mask is back"(f) {
      const waiter = make()
      let inHandler: number | undefined
      const handled = handles(waiter, () => void (inHandler = maskOf(waiter)))
      waiter.program.mask(MaskChange.Block, INT | TERM)
      const own = maskOf(waiter)
      const waits = onWaits(waiter.program, () => send(waiter))
      f.equal("the wait", waiter.wait(TERM, LONG_MS), -Errno.INTR)
      f.equal("times that it slept", waits(), 1)
      f.equal("handlers that ran", handled(), 1)
      f.equal("the mask in the handler", inHandler, 1 << Signal.TERM)
      f.equal("the mask after it", maskOf(waiter), own)
      isRight(f, waiter)
    },
    "a signal that was held back ends it at once"(f) {
      const waiter = make()
      const handled = holdsOne(waiter)
      f.equal("handlers that ran before the wait", handled(), 0)
      f.equal("the wait", waiter.wait(0n, LONG_MS), -Errno.INTR)
      f.equal("handlers that ran", handled(), 1)
      f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
      isRight(f, waiter)
    },
    "such a signal and a wait for no time"(f) {
      const waiter = make()
      const handled = holdsOne(waiter)
      f.equal("the wait", waiter.wait(0n, 0), alwaysLooks ? -Errno.INTR : 0)
      f.equal("handlers that ran", handled(), alwaysLooks ? 1 : 0)
      f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
      send(waiter)
      f.equal("a longer wait", waiter.wait(0n, LONG_MS), -Errno.INTR)
      f.equal("handlers that ran by then", handled(), alwaysLooks ? 2 : 1)
      isRight(f, waiter)
    },
    "such a signal, a wait for no time, and a lock that is taken"(f) {
      const times = atEachTime(make, (waiter, meets) => {
        const handled = holdsOne(waiter)
        onWaits(waiter.program)
        meets(() => f.equal("the wait", waiter.wait(0n, 0), alwaysLooks ? -Errno.INTR : 0))
        f.equal("handlers that ran", handled(), alwaysLooks ? 1 : 0)
        f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
        isRight(f, waiter)
      })
      // `epoll_pwait` is over after its first look.
      f.equal("whether the lock was taken", times > 0, alwaysLooks)
    },
    "such a signal, a wait with a limit, and a lock that is taken"(f) {
      const times = atEachTime(make, (waiter, meets) => {
        const handled = holdsOne(waiter)
        meets(() => f.equal("the wait", waiter.wait(0n, LONG_MS), -Errno.INTR))
        f.equal("handlers that ran", handled(), 1)
        f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
        isRight(f, waiter)
      })
      f.isTrue("the lock was never taken", times > 0)
    },
    "such a signal, and a limit that is over before the call can wait"(f) {
      const waiter = make()
      const handled = holdsOne(waiter)
      whileTimeFlies(2, () => f.equal("the wait", waiter.wait(0n, 1), -Errno.INTR))
      f.equal("handlers that ran", handled(), 1)
      f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
      isRight(f, waiter)
    },
    "what is ready comes before the signal"(f) {
      const waiter = make()
      const handled = holdsOne(waiter)
      waiter.program.list([BUFFER, 1])
      f.equal("write", waiter.program.write(1), 0)
      f.equal("the wait", waiter.wait(0n, LONG_MS), 0)
      f.equal("what it found", waiter.found(), ready)
      f.equal("handlers that ran", handled(), 0)
      f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
      isRight(f, waiter)
    },
    "one that holds the signal back finds nothing"(f) {
      const waiter = make()
      const handled = holdsOne(waiter)
      f.equal("the wait", waiter.wait(INT | TERM, 0), 0)
      f.equal("what it found", waiter.found(), late)
      f.equal("handlers that ran", handled(), 0)
      f.equal("the mask after it", maskOf(waiter), 1 << Signal.INT)
      isRight(f, waiter)
    },
    "a signal that the program leaves for later, and a wait for no time"(f) {
      const waiter = make()
      leaves(waiter)
      onWaits(waiter.program)
      f.equal("the wait", waiter.wait(0n, 0), 0)
      f.equal("what it found", waiter.found(), late)
      isRight(f, waiter)
    },
    "a signal that the program leaves for later, a wait for no time, and a lock that is taken"(f) {
      const times = atEachTime(make, (waiter, meets) => {
        leaves(waiter)
        onWaits(waiter.program)
        meets(() => f.equal("the wait", waiter.wait(0n, 0), 0))
        f.equal("what it found", waiter.found(), late)
        isRight(f, waiter)
      })
      f.equal("whether the lock was taken", times > 0, alwaysLooks)
    },
    "a signal that the program leaves for later, and a wait with a limit"(f) {
      const waiter = make()
      leaves(waiter)
      holdsTime((time) => {
        const unheard = (): void => void (time.at = waiter.h.task.deadline)
        const waits = onWaits(waiter.program, { unheard })
        f.equal("the wait", waiter.wait(0n, LONG_MS), 0)
        f.equal("times that it slept", waits(), 1)
      })
      f.equal("what it found", waiter.found(), late)
      isRight(f, waiter)
    },
    "the program leaves a signal and has something to read by then, and takes the signal in its next wait"(
      f,
    ) {
      const waiter = make()
      leaves(waiter)
      const { program } = waiter
      const { seat } = program.place
      const leavesIt = seat.dispatch
      onWaits(program)
      seat.dispatch = () => {
        seat.dispatch = leavesIt
        program.list([BUFFER, 1])
        f.equal("write", program.write(1), 0)
        return 0
      }
      f.equal("the wait", waiter.wait(0n, LONG_MS), 0)
      f.equal("what it found", waiter.found(), ready)
      f.equal("read", program.read(0), 0)
      const handled = handles(waiter)
      f.equal("the next wait", waiter.wait(0n, LONG_MS), -Errno.INTR)
      f.equal("handlers that ran", handled(), 1)
      isRight(f, waiter)
    },
    // Elsewhere it would have interrupted the program before the call. The wait would hold it back as long as it lasts.
    "a signal that has come is handled before one that holds it back"(f) {
      const waiter = make()
      const handled = handles(waiter)
      let atWait: number | undefined
      onWaits(waiter.program, () => {
        atWait = handled()
        waiter.h.world.by.setSignal(waiter.h.task, Signal.TERM, SignalMode.DEFAULT)
        waiter.h.world.signals.kill(waiter.h.task.pid, Signal.TERM)
      })
      send(waiter)
      f.equal("how it ends", endOf(waiter, INT, LONG_MS), ENDED_BY_TERM)
      f.equal("handlers that ran before it slept", atWait, 1)
      isInRust(f, waiter.h, counted)
    },
    "a signal that it lets in ends the program"(f) {
      const waiter = make()
      waiter.program.mask(MaskChange.Block, TERM)
      waiter.h.world.signals.kill(waiter.h.task.pid, Signal.TERM)
      f.equal("how it ends", endOf(waiter, 0n, LONG_MS), ENDED_BY_TERM)
    },
    "a signal that only it held back ends the program before it has told anything"(f) {
      const waiter = make()
      const { h } = waiter
      const other = new Program(h)
      other.by = childOf(h, h.task)
      onWaits(waiter.program, () => {
        h.world.signals.kill(h.task.pid, Signal.TERM)
        other.list([BUFFER, 1])
        f.equal("write", other.write(1), 0)
      })
      f.equal("how it ends", endOf(waiter, TERM, LONG_MS), ENDED_BY_TERM)
    },
    "without a mask it has the one of the thread"(f) {
      const waiter = make()
      const handled = holdsOne(waiter)
      f.equal("the wait", waiter.wait(undefined, 0), 0)
      f.equal("what it found", waiter.found(), late)
      f.equal("handlers that ran", handled(), 0)
      isRight(f, waiter)
    },
  }
}
const endedBy = (signal: number): string => `ended by signal ${signal}`
const ENDED_BY_TERM = endedBy(Signal.TERM)
/** What a wait answers, or the signal that ends the program in it. */
function endOf(waiter: Waiter, mask: bigint, ms: number): number | string | undefined {
  try {
    return waiter.wait(mask, ms)
  } catch (error) {
    const { task, world } = waiter.h
    if (error === LEAVE) return endedBy(world.kernel.proc(task.slot, P.Kill))
    throw error
  }
}
const cases = Object.fromEntries(
  Object.entries(WAITS).flatMap(([name, kind]) =>
    Object.entries(casesOf(kind)).map(([what, run]): [string, Case] => [`${name}: ${what}`, run]),
  ),
)

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
