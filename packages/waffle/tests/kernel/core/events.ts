/**
 * What `eventfd`, `timerfd`, `signalfd` and `sigtimedwait` answer, and what ends their waits.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/events.ts [CASE...]`.
 */
import { setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { ChildCode, Clock, FdFlag } from "../../../kernel/abi/wire.ts"
import { FROM_THREAD } from "../../../kernel/core-ts/combined/calls.ts"
import { FD_CLOEXEC, FILE_FLAGS } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { MaskChange, Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Flag, TimerClockName, TimerFlag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { SIGNAL_RECORD } from "../../../kernel/core-ts/terminals/kernel/events.ts"
import * as rows from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { setShared, sharedNow, wallNow } from "../../../store/clock.ts"
import { Disposition, Errno, F, P, Signal } from "../core.ts"
import { stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { eventsOf } from "./eventful.ts"
import { comesDue, EDGE, EventProgram, inMs, setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { inTime, toRead } from "./polling.ts"
import { BUFFER, type Piece } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const MOST = 2n ** 64n - 1n
const [NO_SUCH_FD, SECOND_NAME] = [40, 30] as const
const [SHORT_MS, LONG_MS, AN_HOUR_MS] = [20, 100_000, 3_600_000]
const NS_PER_MS = 1e6
const RAN_AND_RESTARTS = 1 | 2
const NONBLOCK = 4

const CALLS = [
  "eventfd",
  "timerfd_create",
  "timerfd_settime",
  "timerfd_gettime",
  "signalfd",
  "sigtimedwait",
  "fd_read",
  "fd_write",
  "fd_close",
] as const
function programOf(): readonly [h: Hand, program: EventProgram] {
  const h = new Hand(false)
  eventsOf(h.world)
  return [h, new EventProgram(h)]
}
const send = (h: Hand, signal: Signal): void => void h.world.kernel.kill(h.task.pid, signal)
const block = (h: Hand, ...signals: Signal[]): void =>
  h.world.kernel.changeMask(
    h.task.slot,
    MaskChange.Block,
    signals.reduce((set, signal) => set | (1 << signal), 0),
  )
/** The flags of an open file that `fcntl` tells, and whether `exec` closes the descriptor. */
function flagsOf(h: Hand, fd: number): string {
  const { kernel } = h.world
  const flags = kernel.fileWord(kernel.file(h.task.home, fd), F.Flags) & FILE_FLAGS
  return `${flags}${kernel.proc(h.task.home, P.Fds + fd) & FD_CLOEXEC ? " cloexec" : ""}`
}
/** That a timer is set to this, give or take the time that a slow computer needs. */
function isSetTo(
  f: Findings,
  what: string,
  program: EventProgram,
  first: number,
  period = 0,
): void {
  const { times } = program
  const left = Number(times.first) / NS_PER_MS
  const isSo = first === 0 ? left === 0 : left > first - LONG_MS / 2 && left <= first
  f.isTrue(`${what}: ${left} ms are left of ${first}`, isSo)
  f.equal(`${what}: its period`, times.period, BigInt(period) * BigInt(NS_PER_MS))
}
/** Runs a handler of the program for this signal, which has `SA_RESTART`. Answers how often it ran. */
function handles(h: Hand, program: EventProgram, signal: Signal): () => number {
  const { kernel } = h.world
  kernel.dispose(h.task.slot, signal, Disposition.Handle, false)
  let ran = 0
  program.place.seat.dispatch = () => {
    if (kernel.claimSignal(h.task.slot) !== signal) return 0
    ran++
    return RAN_AND_RESTARTS
  }
  return () => ran
}

/** Time goes on by this much after the next look at the clock, and then `meanwhile` runs. */
function whenClockIsRead(h: Hand, ms: number, meanwhile: () => void): void {
  const { core } = h.world.kernel
  if (!(core instanceof CheckedCore)) throw new Error("nobody can stop this core at its clock")
  const read = core.readMoment
  core.readMoment = () => {
    const now = read()
    core.readMoment = () => read() + ms
    meanwhile()
    return now
  }
}
const chosen = coreNamed(process.env.LAB_CORE)
const isTypeScript = chosen === Core.TYPESCRIPT
/** TypeScript has the lock when it reads the clock, so nobody comes in between. And the module of a page has no place for a test. */
const COUNTED_MEANWHILE = "another Worker counts a time of the timer while this one reads the clock"

/** Linux writes each eventfd number separately. Only the number in progress can keep waiting. */
function lateWrite(
  f: Findings,
  initial: number,
  numbers: readonly bigint[],
  drained: bigint,
): void {
  const [h, writer] = programOf()
  const other = new EventProgram(h)
  other.by = secondThread(h)
  const fd = writer.eventfd(initial)!
  const width = BigUint64Array.BYTES_PER_ELEMENT
  const pieces = numbers.map((value, index): Piece => {
    const at = BUFFER + index * width
    writer.view.setBigUint64(at, value, true)
    return [at, width]
  })
  writer.list(...pieces)
  const waits = onWaits(writer, () => {
    f.equal("set the flag", h.world.by.setFlags(other.by!, fd, FdFlag.NONBLOCK), 0)
    f.equal("drain the counter", other.take(fd), drained)
  })
  f.equal("writev", writer.write(fd), 0)
  f.equal("all but the last number", writer.moved, (numbers.length - 1) * width)
  f.equal("waits", waits(), 1)
  f.equal("wait site", h.world.kernel.proc(h.task.slot, P.WaitList), 0)
  f.equal("counter", other.take(fd), MOST - 1n)
  f.isWhole(h)
}

const cases: Readonly<Record<string, Case>> = {
  "a number that programs add to and take"(f) {
    const [h, program] = programOf()
    const fd = program.eventfd(7, Flag.NONBLOCK)!
    f.equal("the descriptor", fd, 0)
    f.equal("what it begins with", program.take(fd), 7n)
    f.equal("nothing", program.take(fd), Errno.AGAIN)
    f.equal("its count", program.moved, undefined)
    f.equal("add", program.add(fd, 2n ** 32n), 0)
    f.equal("how much was written", program.moved, 8)
    f.equal("add again", program.add(fd, 5n), 0)
    f.equal("a number above 32 bits", program.take(fd), 2n ** 32n + 5n)
    f.equal("add nothing", program.add(fd, 0n), 0)
    f.equal("still nothing", program.take(fd), Errno.AGAIN)
    f.equal("too much at once", program.add(fd, MOST), Errno.INVAL)
    f.equal("the most", program.add(fd, MOST - 1n), 0)
    f.equal("one more", program.add(fd, 1n), Errno.AGAIN)
    f.equal("add nothing to the most", program.add(fd, 0n), 0)
    f.equal("the most is there", program.take(fd), MOST - 1n)
    const large = program.eventfd(0xffff_ffff)!
    f.equal("the largest that it can begin with", program.take(large), 0xffff_ffffn)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a semaphore gives one at a time"(f) {
    const [h, program] = programOf()
    const fd = program.eventfd(0, Flag.SEMAPHORE | Flag.NONBLOCK)!
    f.equal("add", program.add(fd, 2n ** 32n), 0)
    f.equal("add", program.add(fd, 1n), 0)
    f.equal("one", program.take(fd), 1n)
    f.equal("one", program.take(fd), 1n)
    f.equal("add the most that there is room for", program.add(fd, MOST - 2n ** 32n), 0)
    f.equal("one more than that", program.add(fd, 1n), Errno.AGAIN)
    f.equal("one", program.take(fd), 1n)
    f.equal("then there is room", program.add(fd, 1n), 0)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "too little room, and too much"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const event = program.eventfd(3)!
    const timer = program.timerfd(Clock.MONOTONIC)!
    const signals = program.signalfd(-1, setOf(Signal.INT))!
    block(h, Signal.INT)
    send(h, Signal.INT)
    program.setTime(timer, inMs(1), TimerFlag.ABSTIME)
    program.list([BUFFER, 7])
    for (const fd of [event, timer]) f.equal(`7 bytes of ${fd}`, program.read(fd), Errno.INVAL)
    f.equal("7 bytes for a number", program.write(event), Errno.INVAL)
    f.equal("127 bytes for a signal", program.takeSignals(signals, SIGNAL_RECORD - 1), Errno.INVAL)
    for (const fd of [timer, signals]) f.equal(`write to ${fd}`, program.add(fd, 1n), Errno.INVAL)
    f.equal("the signal still waits", kernel.waitingSignals(h.task.slot), 1 << Signal.INT)
    f.isWhole(h)
  },
  "a number in two pieces"(f) {
    const [h, program] = programOf()
    const event = program.eventfd(3)!
    program.fill(0x55, 32)
    program.view.setBigUint64(BUFFER, 4n, true)
    program.list([BUFFER, 3], [BUFFER + 3, 5])
    f.equal("each piece is a write of its own", program.write(event), Errno.INVAL)
    program.list([BUFFER, 0], [BUFFER, 8])
    f.equal("an empty one doesn't count", program.write(event), 0)
    program.list([BUFFER, 3], [BUFFER + 3, 9])
    f.isWhole(h)
    // TypeScript looks at each piece of a read alone too, and Linux doesn't.
    if (isTypeScript) return
    f.equal("a read", program.read(event), 0)
    f.equal("its count", program.moved, 8)
    f.equal("the number", program.view.getBigUint64(BUFFER, true), 7n)
    f.equal("what is behind it", program.bytes[BUFFER + 8], 0x55)
  },
  // Each is a write of its own, and the call ends at the first one that isn't as long as a number.
  "several numbers in one write"(f) {
    const [h, program] = programOf()
    const event = program.eventfd(0, Flag.NONBLOCK)!
    const write = (
      what: string,
      errno: number,
      count: number,
      ...lengths: readonly number[]
    ): void => {
      program.view.setBigUint64(BUFFER, 4n, true)
      program.view.setBigUint64(BUFFER + 8, 5n, true)
      let at = BUFFER
      program.list(
        ...lengths.map((length): Piece => {
          at += length
          return [at - length, length]
        }),
      )
      f.equal(what, program.write(event), errno)
      if (errno === 0) f.equal(`${what}: how much`, program.moved, count)
    }
    write("two", 0, 16, 8, 8)
    f.equal("their sum", program.take(event), 9n)
    write("two in one piece", Errno.INVAL, 0, 16)
    write("a number and a half", 0, 8, 8, 4)
    f.equal("the first one", program.take(event), 4n)
    write("a half and a number", Errno.INVAL, 0, 4, 8)
    write("an empty piece between them", 0, 16, 8, 0, 8)
    f.equal("their sum", program.take(event), 9n)
    f.equal("nearly the most", program.add(event, MOST - 5n), 0)
    write("room for the first alone", 0, 8, 8, 8)
    f.equal("the most", program.take(event), MOST - 1n)
    f.isWhole(h)
    isInRust(f, h, "eventfd", "fd_write", "fd_read")
  },
  "a late flag after the first eventfd number waits applies to the second"(f) {
    lateWrite(f, 1, [MOST - 1n, 1n], 1n)
  },
  "a late flag after the second eventfd number waits applies to the third"(f) {
    lateWrite(f, 0, [5n, MOST - 1n, 1n], 5n)
  },
  "another file where an event was, between two numbers"(f) {
    const [h, program] = programOf()
    const other = new EventProgram(h)
    other.by = secondThread(h)
    const event = program.eventfd(0)!
    const same = program.dup(event, SECOND_NAME)!
    f.equal("nearly the most", program.add(event, MOST - 5n), 0)
    program.view.setBigUint64(BUFFER, 4n, true)
    program.view.setBigUint64(BUFFER + 8, 5n, true)
    program.list([BUFFER, 8], [BUFFER + 8, 8])
    onWaits(program, () => {
      f.equal("close it", other.close(event), 0)
      f.equal("another file there", other.eventfd(0), event)
      f.equal("take the first", other.take(same), MOST - 1n)
    })
    f.equal("write both", program.write(event), 0)
    f.equal("how much", program.moved, 16)
    f.equal("the second went to the first file", program.take(same), 5n)
    f.isWhole(h)
    isInRust(f, h, "eventfd", "fd_write")
  },
  "how a descriptor is made"(f) {
    const [h, program] = programOf()
    const signals = setOf(Signal.INT)
    const makers: Readonly<Record<string, (flags: number) => number | undefined>> = {
      eventfd: (flags) => program.eventfd(1, flags),
      timerfd: (flags) => program.timerfd(Clock.REALTIME, flags),
      signalfd: (flags) => program.signalfd(-1, signals, flags),
    }
    for (const [name, make] of Object.entries(makers)) {
      f.equal(`${name} without flags`, flagsOf(h, make(0)!), "0")
      f.equal(`${name} that exec closes`, flagsOf(h, make(Flag.CLOEXEC)!), "0 cloexec")
      f.equal(`${name} that doesn't wait`, flagsOf(h, make(Flag.NONBLOCK)!), `${NONBLOCK}`)
      f.equal(`${name} with flags that nobody knows`, make(8), -Errno.INVAL)
    }
    f.equal("a timer as a semaphore", makers.timerfd!(Flag.SEMAPHORE), -Errno.INVAL)
    f.equal("signals as a semaphore", makers.signalfd!(Flag.SEMAPHORE), -Errno.INVAL)
    f.equal("the next descriptor", program.eventfd(0), 9)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "no room for one more"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const child = childOf(h, h.task)
    const fill = (what: string, count: number, make: () => number | undefined): void => {
      let made = 0
      while (made <= count && make()! >= 0) made++
      f.equal(`${what}: how many there are`, made, count)
      f.equal(`${what}: one more`, make(), -Errno.NFILE)
      f.isWhole(h)
      for (let fd = 0; fd < made; fd++) program.close(fd)
      f.equal(`${what}: all are closed`, kernel.proc(h.task.home, P.Fds), 0)
      f.equal(`${what}: then there is room`, make(), 0)
      program.close(0)
    }
    fill("events", rows.MAX_EVENTS, () => program.eventfd(0))
    fill("timers", rows.MAX_TIMERS, () => program.timerfd(Clock.MONOTONIC))
    fill("signals", rows.MAX_SIGNAL_FILES, () => program.signalfd(-1, 1n))
    program.by = child
    setProcessWord(kernel, child.slot, P.FileLimit, 1)
    f.equal("the only descriptor", program.eventfd(0), 0)
    f.equal("no descriptor", program.eventfd(0), -Errno.MFILE)
    f.equal("no descriptor for a timer", program.timerfd(Clock.MONOTONIC), -Errno.MFILE)
    program.by = undefined
    const events = Array.from({ length: rows.MAX_EVENTS }, () => program.eventfd(0)!)
    f.equal("a failed one keeps no row", events.filter((fd) => fd >= 0).length, events.length - 1)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a read waits for a number, and a write for room"(f) {
    const [h, program] = programOf()
    const other = new EventProgram(h)
    const fd = program.eventfd(0)!
    const reads = onWaits(
      program,
      { unheard: () => f.equal("add nothing", other.add(fd, 0n), 0) },
      () => f.equal("add", other.add(fd, 9n), 0),
    )
    f.equal("a read that waits", program.take(fd), 9n)
    f.equal("waits of the read", reads(), 2)
    f.equal("the most", program.add(fd, MOST - 1n), 0)
    const writes = onWaits(program, () => f.equal("take", other.take(fd), MOST - 1n))
    f.equal("a write that waits", program.add(fd, 4n), 0)
    f.equal("waits of the write", writes(), 1)
    f.equal("what came of it", program.take(fd), 4n)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "who is woken by a number"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const fd = program.eventfd(0)!
    const child = childOf(h, h.task)
    const woken = new Set<number>()
    kernel.onWake = (slot) => void woken.add(slot)
    const wakes = (): string => {
      kernel.update(() => {})
      const all = Array.from(woken).join()
      woken.clear()
      return all
    }
    program.by = child
    f.equal("the child's read", program.take(fd), undefined)
    program.by = undefined
    f.equal("woken by a read that waits", wakes(), "")
    program.add(fd, 0n)
    f.equal("woken by nothing", wakes(), "")
    program.add(fd, 1n)
    f.equal("woken by a number", wakes(), `${child.slot}`)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a timer that has come more often than there is room for"(f) {
    const [h, program] = programOf()
    const fd = program.timerfd(Clock.REALTIME, Flag.NONBLOCK)!
    const epoll = program.epoll()!
    f.equal("watch", program.watch(epoll, fd), 0)
    const asks: Readonly<Record<string, () => unknown>> = {
      nobody: () => 0,
      "an epoll": () => program.wait(epoll, 0),
      "gettime, twice": () => {
        program.look(fd)
        return program.look(fd)
      },
    }
    const first = BigInt(Math.floor(wallNow() / 1000) - 10) * 10n ** 9n
    for (const [who, ask] of Object.entries(asks)) {
      f.equal("set", program.setTime(fd, { first, period: 1n }, TimerFlag.ABSTIME), 0)
      f.equal(`${who} asks`, ask(), 0)
      f.equal("wait", program.wait(epoll, 0), 0)
      f.equal(`after ${who}: it can be read`, program.told, `${fd} in`)
      f.isTrue(`after ${who}: some are lost`, (program.take(fd) as bigint) > 2n ** 32n)
    }
    // One that hears only of changes hears of it once.
    const changes = program.epoll()!
    f.equal("watch for changes", program.watch(changes, fd, Ready.In | EDGE), 0)
    f.equal("set it to later", program.setTime(fd, { ...inMs(LONG_MS), period: 1n }), 0)
    const news = (): string => {
      f.equal("wait for changes", program.wait(changes, 0), 0)
      return program.told
    }
    f.equal("before its time", news(), "")
    comesDue(h, fd)
    f.equal("its time", news(), `${fd} in`)
    for (const when of ["once more", "and again"]) f.equal(when, news(), "")
    f.isTrue("none is lost", (program.take(fd) as bigint) > 2n ** 32n)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a timer is set, and tells what it was set to"(f) {
    const [h, program] = programOf()
    const fd = program.timerfd(Clock.MONOTONIC)!
    f.equal("look at a new one", program.look(fd), 0)
    isSetTo(f, "a new one", program, 0)
    f.equal("set", program.setTime(fd, inMs(LONG_MS, 5)), 0)
    isSetTo(f, "before that", program, 0)
    f.equal("look", program.look(fd), 0)
    isSetTo(f, "then", program, LONG_MS, 5)
    f.equal("set without asking", program.setTime(fd, inMs(2 * LONG_MS), 0, false), 0)
    f.equal(
      "nothing is written then",
      program.times.period,
      0x7e7e7e7e7e7e7e7en * 10n ** 9n + 0x7e7e7e7en,
    )
    f.equal("turn it off", program.setTime(fd, inMs(0, 5)), 0)
    isSetTo(f, "before it was off", program, 2 * LONG_MS)
    program.look(fd)
    // As on Linux, one that is off keeps its period.
    isSetTo(f, "one that is off", program, 0, 5)
    const moment = BigInt(Math.round(sharedNow() + LONG_MS)) * BigInt(NS_PER_MS)
    f.equal("a moment", program.setTime(fd, { first: moment, period: 0n }, TimerFlag.ABSTIME), 0)
    program.look(fd)
    isSetTo(f, "until that moment", program, LONG_MS + 1)
    f.equal("a length of 1 ns", program.setTime(fd, { first: 10n ** 12n, period: 1n }), 0)
    program.look(fd)
    f.equal("a period of 1 ns", program.times.period, 1n)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "times and clocks that are none"(f) {
    const [h, program] = programOf()
    const fd = program.timerfd(TimerClockName.BOOTTIME)!
    program.setTime(fd, inMs(LONG_MS, 7))
    const second = 10n ** 9n
    const wrong: Readonly<Record<string, readonly [bigint, bigint]>> = {
      "a first time below 0": [-second, 0n],
      "a period below 0": [second, -second],
      "nanoseconds below 0": [-1n, 0n],
    }
    for (const [what, [first, period]] of Object.entries(wrong))
      f.equal(what, program.setTime(fd, { first, period }), -Errno.INVAL)
    const bytes = 16
    program.setTime(fd, inMs(LONG_MS, 7))
    program.view.setInt32(2048 + bytes + 8, 1e9, true)
    f.equal("flags that nobody knows", program.setTime(fd, inMs(1), 4), -Errno.INVAL)
    f.equal("cancel when the clock is set", program.setTime(fd, inMs(LONG_MS), 2), 0)
    isSetTo(f, "what failed has changed nothing", program, LONG_MS, 7)
    f.equal("not open", program.setTime(NO_SUCH_FD, inMs(1)), -Errno.BADF)
    f.equal("a look at nothing", program.look(NO_SUCH_FD), -Errno.BADF)
    program.pipe()
    f.equal("no timer", program.setTime(1, inMs(1)), -Errno.INVAL)
    f.equal("a look at no timer", program.look(1), -Errno.INVAL)
    for (const clock of [TimerClockName.REALTIME_ALARM, TimerClockName.BOOTTIME_ALARM])
      f.equal(`clock ${clock}`, program.timerfd(clock, 8), -Errno.PERM)
    for (const clock of [2, 3, 4, 10, -1])
      f.equal(`clock ${clock}`, program.timerfd(clock), -Errno.INVAL)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a timer that is due"(f) {
    const [h, program] = programOf()
    const fd = program.timerfd(Clock.REALTIME, Flag.NONBLOCK)!
    f.equal("one that is off", program.take(fd), Errno.AGAIN)
    program.setTime(fd, inMs(1), TimerFlag.ABSTIME)
    f.equal("once, long ago", program.take(fd), 1n)
    f.equal("and not again", program.take(fd), Errno.AGAIN)
    program.look(fd)
    isSetTo(f, "afterwards", program, 0)
    program.setTime(fd, inMs(1), TimerFlag.ABSTIME)
    f.equal("set it anew", program.setTime(fd, inMs(LONG_MS)), 0)
    isSetTo(f, "one that was due", program, 0)
    f.equal("what nobody has read is forgotten", program.take(fd), Errno.AGAIN)
    const now = BigInt(Math.floor(wallNow())) * BigInt(NS_PER_MS)
    const second = 10n ** 9n
    const since = { first: now - 10n * second, period: 3n * second }
    program.setTime(fd, since, TimerFlag.ABSTIME)
    program.look(fd)
    const left = Number(program.times.first) / NS_PER_MS
    f.isTrue(`until the next one: ${left}`, left > 0 && left <= 3000)
    f.equal("every 3 seconds", program.take(fd), 4n)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a timer until a moment asks the clock that it names"(f) {
    const [h, program] = programOf()
    // Somebody has set the computer's clock back by an hour since the page began.
    setShared(performance.timeOrigin + AN_HOUR_MS)
    try {
      for (const [clock, now] of [
        [Clock.REALTIME, wallNow],
        [Clock.MONOTONIC, sharedNow],
        [TimerClockName.BOOTTIME, sharedNow],
      ] as const) {
        const fd = program.timerfd(clock)!
        const first = BigInt(Math.round(now() + LONG_MS)) * BigInt(NS_PER_MS)
        const isSet = program.setTime(fd, { first, period: 0n }, TimerFlag.ABSTIME)
        f.equal(`set one of clock ${clock}`, isSet, 0)
        program.look(fd)
        isSetTo(f, `one of clock ${clock}`, program, LONG_MS + 1)
      }
    } finally {
      setShared(performance.timeOrigin)
    }
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  [COUNTED_MEANWHILE](f) {
    const [h, program] = programOf()
    const fd = program.timerfd(Clock.MONOTONIC)!
    const other = new EventProgram(h)
    other.by = childOf(h, h.task)
    const [period, sooner] = [3 * LONG_MS, LONG_MS]
    program.setTime(fd, inMs(sooner, period))
    // The other one gets to the timer first, after this one has read the clock.
    whenClockIsRead(h, sooner + SHORT_MS, () => other.look(fd))
    f.equal("look", program.look(fd), 0)
    const left = Number(program.times.first) / NS_PER_MS
    f.isTrue(`${left} ms are left, and the period has ${period}`, left > 0 && left <= period)
    program.setTime(fd, inMs(sooner, period))
    whenClockIsRead(h, sooner + SHORT_MS, () => other.look(fd))
    f.equal("set it anew", program.setTime(fd, inMs(sooner)), 0)
    const old = Number(program.times.first) / NS_PER_MS
    f.isTrue(`${old} ms were left, and the period has ${period}`, old > 0 && old <= period)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a timer that goes on always has some time left"(f) {
    const [h, program] = programOf()
    const fd = program.timerfd(Clock.MONOTONIC)!
    // So short that the moment of the next one is rounded to that of the last one.
    program.setTime(fd, { first: 1n, period: 100n }, TimerFlag.ABSTIME)
    for (let look = 0; look < 100; look++) {
      program.look(fd)
      f.isTrue("no time is left", program.times.first > 0n)
    }
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "signals that a program reads"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const both = setOf(Signal.INT, Signal.HUP, Signal.KILL, Signal.STOP)
    const fd = program.signalfd(-1, both, Flag.NONBLOCK)!
    const row = kernel.fileWord(kernel.file(h.task.home, fd), F.Target) * rows.SignalFile.WORDS
    const wanted = (): number => kernel.words[rows.SIGNAL_BASE + row + rows.SignalFile.Mask]!
    f.equal("nobody can read SIGKILL and SIGSTOP", wanted(), (1 << Signal.INT) | (1 << Signal.HUP))
    f.equal("without a signal", program.takeSignals(fd), Errno.AGAIN)
    block(h, Signal.INT, Signal.HUP, Signal.TSTP)
    for (const signal of [Signal.INT, Signal.TSTP, Signal.HUP]) send(h, signal)
    f.equal("room for one", program.takeSignals(fd, 2 * SIGNAL_RECORD - 1), "1 0 0 0")
    f.equal("the others", program.takeSignals(fd), "2 0 0 0")
    for (const signal of [Signal.INT, Signal.HUP]) send(h, signal)
    f.equal("two at once", program.takeSignals(fd), "1 0 0 0, 2 0 0 0")
    f.equal("no more", program.takeSignals(fd), Errno.AGAIN)
    f.equal("what waits", kernel.waitingSignals(h.task.slot), 1 << Signal.TSTP)
    const others = setOf(Signal.TSTP, Signal.KILL, Signal.STOP)
    f.equal("ask for others", program.signalfd(fd, others), fd)
    f.equal("nor later", wanted(), 1 << Signal.TSTP)
    f.equal("it has them", program.takeSignals(fd), "20 0 0 0")
    f.equal("its flags stay", flagsOf(h, fd), `${NONBLOCK}`)
    f.equal("flags that nobody knows", program.signalfd(fd, 1n, 8), -Errno.INVAL)
    f.equal("not open", program.signalfd(NO_SUCH_FD, 1n), -Errno.BADF)
    program.pipe()
    f.equal("no signals", program.signalfd(1, 1n), -Errno.INVAL)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a signal for one thread is only for that thread"(f) {
    const [h, first] = programOf()
    const { kernel } = h.world
    const second = new EventProgram(h)
    second.by = secondThread(h)
    const { slot } = second.by
    for (const each of [slot, h.task.slot])
      kernel.changeMask(each, MaskChange.Block, 1 << Signal.INT)
    const fd = first.signalfd(-1, setOf(Signal.INT), Flag.NONBLOCK)!
    const looksAt = (what: string, program: EventProgram, want: string): void => {
      f.equal(what, program.poll(toRead(fd), inTime(Clock.MONOTONIC, 0)), 0)
      f.equal(`${what}, the answer`, program.heard, want)
    }
    setProcessWord(kernel, slot, P.Pending, 1 << Signal.INT)
    looksAt("a poll of the other thread", first, "2 time")
    f.equal("a read of the other thread", first.takeSignals(fd), Errno.AGAIN)
    looksAt("a poll of its thread", second, "1 in")
    const taken = `${Signal.INT} ${FROM_THREAD} ${h.task.pid} 0`
    f.equal("a read of its thread", second.takeSignals(fd), taken)
    looksAt("a poll after that", second, "2 time")
    f.isWhole(h)
    isInRust(f, h, "signalfd", "fd_read", "poll_oneoff")
  },
  "what became of a child"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const signals = setOf(Signal.CHLD)
    const fd = program.signalfd(-1, signals)!
    block(h, Signal.CHLD)
    const leaves = (status: number): string => {
      const child = childOf(h, h.task)
      kernel.end(child.slot, status)
      return `${child.pid}`
    }
    const pid = leaves(3 << 8)
    f.equal("one that has left", program.takeSignals(fd), `17 ${ChildCode.EXITED} ${pid} 3`)
    const killed = leaves(Signal.KILL)
    f.equal("a wait", program.sigtimedwait(signals), 0)
    const wanted = `17 ${ChildCode.KILLED} ${killed} ${Signal.KILL} 0 0 0`
    f.equal("one that was killed", program.sender, wanted)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  // The process has heard of a child before that. What it heard then isn't said again.
  "whoever sends SIGCHLD is told, and no child"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const { pid, slot } = h.task
    const signals = setOf(Signal.CHLD)
    const fd = program.signalfd(-1, signals)!
    block(h, Signal.CHLD)
    for (const [who, from, sender] of [
      ["the host", undefined, 0],
      ["a program", slot, pid],
    ] as const) {
      const child = childOf(h, h.task)
      kernel.end(child.slot, 3 << 8)
      f.equal("the child", program.takeSignals(fd), `17 ${ChildCode.EXITED} ${child.pid} 3`)
      const told = `17 ${ChildCode.SENT} ${sender} 0`
      f.equal(`${who} sends`, kernel.kill(pid, Signal.CHLD, from), 0)
      f.equal(`a read, from ${who}`, program.takeSignals(fd), told)
      f.equal(`${who} sends again`, kernel.kill(pid, Signal.CHLD, from), 0)
      f.equal("a wait", program.sigtimedwait(signals), 0)
      f.equal(`the wait, from ${who}`, program.sender, `${told} 0 0 0`)
    }
    f.isWhole(h)
    isInRust(f, h, "fd_read", "sigtimedwait")
  },
  "a read waits for a signal"(f) {
    const [h, program] = programOf()
    const other = new EventProgram(h)
    const fd = program.signalfd(-1, setOf(Signal.HUP))!
    block(h, Signal.INT, Signal.HUP)
    const waits = onWaits(
      program,
      () => send(h, Signal.INT),
      () => void other.signalfd(fd, setOf(Signal.INT)),
    )
    f.equal("a change of what it is for ends the wait", program.takeSignals(fd), "2 0 0 0")
    f.equal("waits", waits(), 2)
    onWaits(program, () => send(h, Signal.INT))
    f.equal("a signal ends it", program.takeSignals(fd), "2 0 0 0")
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a new time and new signals wake whoever waits"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const other = new EventProgram(h)
    const [timer, signals] = [
      program.timerfd(Clock.MONOTONIC)!,
      program.signalfd(-1, setOf(Signal.INT))!,
    ]
    other.by = childOf(h, h.task)
    const { slot } = other.by
    const isWokenBy = (what: string, act: () => number | undefined, want: number): void => {
      const wake = kernel.proc(slot, P.Wake)
      f.equal(what, act(), want)
      f.isTrue(`${what}: nobody was woken`, kernel.proc(slot, P.Wake) !== wake)
    }
    f.equal("a read of the timer", other.take(timer), undefined)
    isWokenBy("a new time", () => program.setTime(timer, inMs(LONG_MS)), 0)
    f.equal("a read of signals", other.takeSignals(signals), undefined)
    isWokenBy("new signals", () => program.signalfd(signals, setOf(Signal.HUP)), signals)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a wait for signals"(f) {
    const [h, program] = programOf()
    const both = setOf(Signal.INT, Signal.HUP)
    f.equal("no time", program.sigtimedwait(both, 0), -Errno.AGAIN)
    const begin = performance.now()
    program.onPark = () => {}
    f.equal("a short time", program.sigtimedwait(both, SHORT_MS), -Errno.AGAIN)
    f.isTrue("it was over too soon", performance.now() - begin > SHORT_MS - 0.01)
    block(h, Signal.INT, Signal.HUP, Signal.TSTP)
    for (const signal of [Signal.TSTP, Signal.INT, Signal.HUP]) send(h, signal)
    f.equal("one of two", program.sigtimedwait(both, 0), 0)
    f.equal("the lowest", program.sender, "1 0 0 0 0 0 0")
    f.equal("the other", program.sigtimedwait(both), 0)
    f.equal("who sent it", program.sender, "2 0 0 0 0 0 0")
    const waits = onWaits(program, { unheard: () => {} }, () => send(h, Signal.HUP))
    f.equal("one that comes later", program.sigtimedwait(both, LONG_MS), 0)
    f.equal("waits", waits(), 2)
    f.equal("a time that is none", program.sigtimedwait(both, -1), -Errno.INVAL)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a signal that a thread has sent"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    program.by = secondThread(h)
    const { slot } = program.by
    const signals = setOf(Signal.INT)
    for (const each of [slot, h.task.slot])
      kernel.changeMask(each, MaskChange.Block, 1 << Signal.INT)
    setProcessWord(kernel, slot, P.Pending, 1 << Signal.INT)
    f.equal("to this thread", program.sigtimedwait(signals), 0)
    f.equal("who sent it", program.sender, `2 ${FROM_THREAD} ${h.task.pid} 0 0 0 0`)
    send(h, Signal.INT)
    f.equal("to the process", program.sigtimedwait(signals), 0)
    f.equal("nobody knows who sent that", program.sender, "2 0 0 0 0 0 0")
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "a handler ends a wait for signals, and not a read"(f) {
    const [h, program] = programOf()
    const other = new EventProgram(h)
    const ran = handles(h, program, Signal.HUP)
    onWaits(program, () => send(h, Signal.HUP))
    f.equal("a wait", program.sigtimedwait(setOf(Signal.INT)), -Errno.INTR)
    f.equal("handlers that ran", ran(), 1)
    const fd = program.eventfd(0)!
    const waits = onWaits(
      program,
      () => send(h, Signal.HUP),
      () => void other.add(fd, 6n),
    )
    f.equal("a read goes on after it", program.take(fd), 6n)
    f.equal("waits of the read", waits(), 2)
    f.equal("handlers that ran by then", ran(), 2)
    f.isWhole(h)
    isInRust(f, h, ...CALLS)
  },
  "another thread closes what a read waits for"(f) {
    const [h, program] = programOf()
    const { kernel } = h.world
    const other = new EventProgram(h)
    other.by = secondThread(h)
    const [fd, copy] = [program.eventfd(0)!, 1]
    program.dup(fd, copy)
    const file = kernel.file(h.task.home, fd)
    onWaits(program, () => {
      f.equal("close", other.close(fd), 0)
      f.equal("another one in its place", other.eventfd(99), fd)
      f.equal("add", other.add(copy, 5n), 0)
      f.equal("close the copy", other.close(copy), 0)
    })
    f.equal("the read goes on with its file", program.take(fd), 5n)
    f.equal("the file is closed afterwards", kernel.fileWord(file, F.Kind), 0)
    f.equal("the other one is as it was", program.take(fd), 99n)
    f.isWhole(h)
    isInRust(f, h, "fd_read", "fd_write", "fd_close", "eventfd")
  },
}

stopClock()
await chooseCore(chosen, coreFile)
const hasNoPlace = isTypeScript || chosen === Core.RUST
await runCases(cases, (name) => hasNoPlace && name === COUNTED_MEANWHILE)
