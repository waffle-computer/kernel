/**
 * How a call waits: what ends its wait, what becomes of its open file, and the signal handlers that are due when it is over.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/waiting.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Clock } from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { Disposition, Errno, P, Signal, Task } from "../core.ts"
import { stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Case, childOf, type Findings, runCases, thread } from "./findings.ts"
import { Asleep, BUFFER, Program } from "./program.ts"
import { chooseCore } from "./version.ts"
import { Timing } from "./timers.ts"
import { type Told, Watching } from "./watching.ts"

const PIPE_BYTES = 65536
const LITTLE = 100
const LONG_SLEEP_MS = 100_000
const SHORT_SLEEP_MS = 20
const TIMER_BYTES = 8
/** What a program's dispatcher answers after a handler, and after one with `SA_RESTART`. */
const RAN = 1
const RAN_AND_RESTARTS = 1 | 2
const [OLD, NEW] = [0x4f, 0x4e]
const chosen = coreNamed(process.env.LAB_CORE)

const kept = ({ task, world }: Hand): number => world.kernel.proc(task.slot, P.Uses)
/** A second thread of the first process. */
function secondThread(h: Hand): Task {
  const { kernel } = h.world
  const slot = thread(h, h.task, true)
  h.task.threaded = true
  return new Task(slot, h.task.pid, h.task.slot, kernel.proc(slot, P.Thread))
}
/** The handler of `SIGINT` runs `act`. Answers how often it ran. */
function handles(h: Hand, program: Program, answer: number, act = (): void => {}): () => number {
  const { kernel } = h.world
  kernel.dispose(h.task.slot, Signal.INT, Disposition.Handle, false)
  let handled = 0
  program.place.seat.dispatch = () => {
    if (kernel.claimSignal(h.task.slot) !== Signal.INT) return 0
    handled++
    act()
    return answer
  }
  return () => handled
}
/** The first wait runs `act`, and the program is not there to wait for more. */
function onFirstWait(program: Program, act: () => void): () => number {
  let waits = 0
  program.onPark = () => {
    if (++waits > 1) throw new Asleep("it waits again")
    act()
  }
  return () => waits
}
const send = ({ task, world: { kernel } }: Hand): void => void kernel.kill(task.pid, Signal.INT)
function writes(f: Findings, program: Program, fd: number, byte: number): void {
  program.fill(byte)
  program.list([BUFFER, LITTLE])
  f.equal(`write to ${fd}`, program.write(fd), 0)
}
/** A read of more than a step has keeps its file from the beginning, and any other one only while it waits. */
function reads(f: Findings, program: Program, fd: number, byte: number, most = PIPE_BYTES): void {
  program.list([BUFFER, most])
  f.equal(`read of ${fd}`, program.read(fd), 0)
  f.equal(`read of ${fd}, its count`, program.moved, LITTLE)
  f.equal(`read of ${fd}, the pipe`, program.bytes[BUFFER], byte)
}
/** That the program's last call needed nothing of the TypeScript core. */
function isInRust(f: Findings, { world: { kernel } }: Hand, name: string): void {
  if (!(kernel.core instanceof CheckedCore)) return
  const { taken, missed } = kernel.core.tally.calls[name]!
  f.equal(`${name}, calls in TypeScript`, missed, 0)
  f.isTrue(`${name} was never made`, taken > 0)
}
/** The next read is of a timer. */
function readsTimer(program: Program, fd: number, bytes = TIMER_BYTES): number | undefined {
  program.list([BUFFER, bytes])
  return program.read(fd)
}
/** How often the timer was due, as the last read brought it. */
const ticksOf = (program: Program): number => Number(program.view.getBigUint64(BUFFER, true))
/** Until when the program sleeps, in milliseconds from now on. */
const sleepsFor = (task: Task): number => task.deadline - performance.now()
/** Time goes on while a test runs. */
const isAbout = (milliseconds: number, wanted: number): boolean =>
  milliseconds > wanted - 10_000 && milliseconds <= wanted
const textOf = (told: Told): string => told.map(([events, fd]) => `${events} of ${fd}`).join()

const cases: Readonly<Record<string, Case>> = {
  "another thread puts a pipe in the place of the one that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    const other = (writer.by = secondThread(h))
    const waits = onFirstWait(reader, () => {
      f.isTrue("the thread keeps no file while it waits", kept(h) !== 0)
      f.equal("the other pipe for the descriptor", h.world.calls.dup(other, 2, 0, true, false), 0)
      writes(f, writer, 3, NEW)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD)
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    reads(f, reader, 0, NEW)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "another thread closes the only reading end while a read waits"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    const other = (writer.by = secondThread(h))
    onFirstWait(reader, () => {
      f.equal("close", h.world.calls.close(other, 0), 0)
      writes(f, writer, 1, OLD)
    })
    reads(f, reader, 0, OLD, LITTLE)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("a read afterwards", reader.read(0), Errno.BADF)
    f.isWhole(h)
  },
  "a handler puts a pipe in the place of the one that a read waits for"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    const other = (writer.by = secondThread(h))
    const handled = handles(h, reader, RAN_AND_RESTARTS, () => {
      f.equal("a file that the thread keeps in the handler", kept(h), 0)
      f.equal("the other pipe for the descriptor", h.world.calls.dup(other, 2, 0, true, false), 0)
      writes(f, writer, 3, NEW)
    })
    onFirstWait(reader, () => send(h))
    // The call is made again as a whole, so the descriptor counts anew.
    reads(f, reader, 0, NEW)
    f.equal("handlers that ran", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a handler without SA_RESTART ends a read that waits"(f) {
    const h = new Hand(false)
    const reader = new Program(h)
    reader.pipe()
    secondThread(h)
    const handled = handles(h, reader, RAN)
    onFirstWait(reader, () => send(h))
    reader.list([BUFFER, LITTLE])
    f.equal("read", reader.read(0), Errno.INTR)
    f.equal("its count", reader.moved, undefined)
    f.equal("handlers that ran", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "an exception ends a read that waits, and one of another pipe follows"(f) {
    const h = new Hand(false)
    const [reader, writer] = [new Program(h), new Program(h)]
    reader.pipe()
    reader.pipe()
    writer.by = secondThread(h)
    reader.onPark = () => {
      throw new RangeError("Maximum call stack size exceeded.")
    }
    reader.list([BUFFER, LITTLE])
    let error: unknown
    try {
      reader.read(0)
    } catch (thrown) {
      error = thrown
    }
    f.isTrue("it threw", error instanceof RangeError)
    writes(f, writer, 1, OLD)
    writes(f, writer, 3, NEW)
    reads(f, reader, 2, NEW)
    f.equal("a file that the thread still keeps", kept(h), 0)
    reads(f, reader, 0, OLD)
    f.isWhole(h)
  },
  "a handler is due when a write and a read come, and they are made first"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    program.pipe()
    let moved: number | undefined
    const handled = handles(h, program, RAN, () => void (moved = program.moved))
    send(h)
    writes(f, program, 1, OLD)
    f.equal("handlers that ran after the write", handled(), 1)
    f.equal("the count that the handler finds", moved, LITTLE)
    f.equal("the count after it", program.moved, LITTLE)
    send(h)
    reads(f, program, 0, OLD)
    f.equal("handlers that ran after the read", handled(), 2)
    f.isWhole(h)
    isInRust(f, h, "fd_write")
    isInRust(f, h, "fd_read")
  },
  "a sleep is over with its time"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => void waits++
    f.equal("no time at all", program.sleep(Clock.MONOTONIC, 0, true), 0)
    f.equal("a time long ago", program.sleep(Clock.REALTIME, 1000.5, false), 0)
    f.equal("waits for that", waits, 0)
    const now = (): number => performance.timeOrigin + performance.now()
    for (const isLong of [true, false])
      for (const clock of [Clock.REALTIME, Clock.MONOTONIC]) {
        const begin = now()
        waits = 0
        const time = isLong ? SHORT_SLEEP_MS : begin + SHORT_SLEEP_MS
        const what = `${isLong ? "so long" : "until"} on clock ${clock}`
        f.equal(what, program.sleep(clock, time, isLong), 0)
        // Its nanoseconds are cut to whole ones.
        f.isTrue(`${what}: it was over too soon`, now() - begin > SHORT_SLEEP_MS - 0.01)
        f.isTrue(`${what}: it did not wait`, waits > 0)
        f.equal(`${what}: what it had left`, program.left, undefined)
      }
    isInRust(f, h, "clock_nanosleep")
    f.equal("a clock that is none", program.sleep(7 as Clock, 0, true), -Errno.INVAL)
    f.isWhole(h)
  },
  "a handler ends a sleep, and the program gets the rest"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let onHandler: number | undefined
    // `SA_RESTART` does nothing for a sleep.
    const handled = handles(h, program, RAN_AND_RESTARTS, () => void (onHandler = program.left))
    onFirstWait(program, () => send(h))
    f.equal("sleep", program.sleep(Clock.MONOTONIC, LONG_SLEEP_MS, true), -Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    const left = program.left ?? -1
    f.isTrue(`it has ${left} ms left`, left > LONG_SLEEP_MS - 10_000 && left <= LONG_SLEEP_MS)
    f.equal("the rest that the handler finds", onHandler, undefined)
    onFirstWait(program, () => send(h))
    const until = performance.timeOrigin + performance.now() + LONG_SLEEP_MS
    f.equal("until a time", program.sleep(Clock.REALTIME, until, false), -Errno.INTR)
    f.equal("the rest of that", program.left, undefined)
    f.isWhole(h)
    isInRust(f, h, "clock_nanosleep")
  },
  "somebody else wakes a sleep too early"(f) {
    const h = new Hand(false)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => {
      if (++waits > 3) throw new Asleep("it waits again")
      h.world.kernel.wakeProcess(h.task.slot)
    }
    f.equal("sleep", program.sleep(Clock.MONOTONIC, LONG_SLEEP_MS, true), undefined)
    f.equal("waits", waits, 4)
    f.isWhole(h)
  },
  "a read waits until a timer is due"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    let waits = 0
    program.onPark = () => void waits++
    const begin = performance.now()
    timing.set(timer, SHORT_SLEEP_MS)
    f.equal("read", readsTimer(program, timer), 0)
    f.isTrue("it was over too soon", performance.now() - begin > SHORT_SLEEP_MS - 0.01)
    f.isTrue("it did not wait", waits > 0)
    f.equal("its count", program.moved, TIMER_BYTES)
    f.equal("how often it was due", ticksOf(program), 1)
    const waitsAgain = onFirstWait(program, () => {
      f.equal("a timer that is off: until when it waits", h.task.deadline, Infinity)
      timing.set(timer, -1)
    })
    f.equal("read once it is set again", readsTimer(program, timer), 0)
    f.equal("waits until it is set again", waitsAgain(), 1)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "somebody sets a timer while a read waits for it"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    timing.set(timer, LONG_SLEEP_MS)
    const sleeps: number[] = []
    const sets = [() => timing.set(timer, LONG_SLEEP_MS / 2), () => timing.set(timer, undefined)]
    const last = (): void => timing.set(timer, -1)
    program.onPark = () => {
      sleeps.push(sleepsFor(h.task))
      const set = sets.shift() ?? last
      set()
    }
    f.equal("read", readsTimer(program, timer), 0)
    f.equal("how often it was due", ticksOf(program), 1)
    const [first = 0, second = 0, third = 0] = sleeps
    f.equal("waits", sleeps.length, 3)
    f.isTrue(`first it sleeps for ${first} ms`, isAbout(first, LONG_SLEEP_MS))
    f.isTrue(`then for ${second} ms`, isAbout(second, LONG_SLEEP_MS / 2))
    f.equal("then for ever", third, Infinity)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a read takes what another one waits for, and tells it that the timer was due"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, waiter, timing] = [new Program(h), new Program(h), new Timing(h)]
    const other = (waiter.by = secondThread(h))
    const timer = timing.create()
    const begin = performance.now()
    timing.set(timer, SHORT_SLEEP_MS)
    const deadlines: number[] = []
    waiter.onPark = () => {
      deadlines.push(other.deadline)
      if (deadlines.length > 1) throw new Asleep("it waits again")
      while (performance.now() - begin <= SHORT_SLEEP_MS);
      const wakes = kernel.proc(other.slot, P.Wake)
      f.equal("the read that comes by", readsTimer(program, timer), 0)
      f.equal("how often it was due", ticksOf(program), 1)
      f.isTrue("nobody woke the other one", kernel.proc(other.slot, P.Wake) !== wakes)
    }
    f.equal("the read that waited", readsTimer(waiter, timer), undefined)
    f.equal("waits", deadlines.length, 2)
    f.equal("until when it waits now that the timer is off", deadlines[1], Infinity)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "a timer with a period counts what nobody has read"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    // Three periods and a half after it was due first.
    timing.set(timer, -3.5 * LONG_SLEEP_MS, LONG_SLEEP_MS)
    f.equal("read", readsTimer(program, timer, LITTLE), 0)
    f.equal("its count", program.moved, TIMER_BYTES)
    f.equal("how often it was due", ticksOf(program), 4)
    let sleeps = 0
    const waits = onFirstWait(program, () => {
      sleeps = sleepsFor(h.task)
      timing.set(timer, -1)
    })
    f.equal("the next read", readsTimer(program, timer), 0)
    f.equal("waits", waits(), 1)
    f.isTrue(`it sleeps for ${sleeps} ms`, isAbout(sleeps, LONG_SLEEP_MS / 2))
    f.equal("too little room", readsTimer(program, timer, TIMER_BYTES - 1), Errno.INVAL)
    const other = timing.create(true)
    f.equal("a timer that nobody waits for", readsTimer(program, other), Errno.AGAIN)
    timing.set(other, -1)
    f.equal("and once it is due", readsTimer(program, other), 0)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "an epoll watches one of many timers"(f) {
    const h = new Hand(false)
    const [program, timing, watching] = [new Program(h), new Timing(h), new Watching(h)]
    const timers = Array.from({ length: 8 }, () => timing.create())
    for (const timer of timers) timing.set(timer, LONG_SLEEP_MS)
    const [first = 0, ...others] = timers
    const epoll = watching.create()
    watching.control(epoll, Ctl.ADD, first, Ready.In)
    timing.set(first, -1)
    f.equal("news of it", textOf(watching.told(epoll)), `${Ready.In} of ${first}`)
    for (const timer of others) {
      let sleeps = 0
      program.onPark = () => {
        sleeps = sleepsFor(h.task)
        throw new Asleep("it waits")
      }
      f.equal(`read of timer ${timer}`, readsTimer(program, timer), undefined)
      f.isTrue(`timer ${timer} is due in ${sleeps} ms`, isAbout(sleeps, LONG_SLEEP_MS))
    }
    f.isWhole(h)
  },
  "a handler runs while a read waits for a timer"(f) {
    const h = new Hand(false)
    const [program, timing] = [new Program(h), new Timing(h)]
    const timer = timing.create()
    timing.set(timer, LONG_SLEEP_MS)
    let handled = handles(h, program, RAN_AND_RESTARTS, () => timing.set(timer, -1))
    onFirstWait(program, () => send(h))
    f.equal("read with SA_RESTART", readsTimer(program, timer), 0)
    f.equal("handlers that ran", handled(), 1)
    timing.set(timer, LONG_SLEEP_MS)
    handled = handles(h, program, RAN)
    onFirstWait(program, () => send(h))
    f.equal("read without it", readsTimer(program, timer), Errno.INTR)
    f.equal("handlers that ran then", handled(), 1)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
  "an epoll hears of what a pipe's calls do"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const [program, watching] = [new Program(h), new Watching(h)]
    program.pipe()
    const [reads_, writes_] = [watching.create(), watching.create()]
    watching.control(reads_, Ctl.ADD, 0, Ready.In)
    watching.control(writes_, Ctl.ADD, 1, Ready.Out)
    const [forBytes, forRoom] = [childOf(h, h.task, WORKER), childOf(h, h.task, WORKER)]
    const woken = new Set<number>()
    kernel.onWake = (slot) => void woken.add(slot)
    const wokenBy = (what: string, act: () => number | undefined, ...wanted: Task[]): void => {
      woken.clear()
      f.equal(what, act(), 0)
      kernel.update(() => {})
      f.equal(`woken by ${what}`, Array.from(woken).join(), wanted.map(({ slot }) => slot).join())
    }
    const sleeps = (task: Task, epoll: number): void => {
      const { proc } = h.world.seat
      h.world.seat.proc = task
      watching.sleepOn(epoll)
      h.world.seat.proc = proc
    }
    sleeps(forBytes, reads_)
    program.list([BUFFER, PIPE_BYTES])
    wokenBy("a write", () => program.write(1), forBytes)
    wokenBy("a write that finds no room", () => program.write(1) ?? 0)
    f.equal("news for the reader", textOf(watching.told(reads_)), `${Ready.In} of 0`)
    f.equal("news for the writer", textOf(watching.told(writes_)), "")
    sleeps(forRoom, writes_)
    // The first process still waits for room too, since its write found none.
    wokenBy("a read", () => program.read(0), h.task, forRoom)
    f.equal("news for the reader of an empty pipe", textOf(watching.told(reads_)), "")
    f.equal(
      "news for the writer of an empty pipe",
      textOf(watching.told(writes_)),
      `${Ready.Out} of 1`,
    )
    // The children have the writing end too.
    for (const child of [forBytes, forRoom]) h.world.calls.close(child, 1)
    sleeps(forBytes, reads_)
    wokenBy("the end of the writer", () => h.world.five.close(1), forBytes)
    f.equal("news of the end", textOf(watching.told(reads_)), `${Ready.Hup} of 0`)
    f.isWhole(h)
    isInRust(f, h, "fd_read")
  },
}

stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, () => false)
