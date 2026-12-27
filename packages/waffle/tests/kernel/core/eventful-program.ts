/** A program that makes the calls of `eventfd`, `timerfd`, `signalfd` and `epoll`. */
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import {
  EVENT_BYTES,
  SIGINFO_BYTES,
  TIMER_BYTES,
} from "../../../kernel/core-ts/terminals/event-calls.ts"
import { Ctl, EpollBit } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { SIGNAL_RECORD, SignalRecord } from "../../../kernel/core-ts/terminals/kernel/events.ts"
import { Timer, TIMER_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { F } from "../core.ts"
import { ANSWERS, BUFFER, OUT, PROC, Program } from "./program.ts"

/** Behind the answers of `stat` and before the bytes of the program. */
const [SETTING, BEFORE, SET, TAKEN, INFO, WAIT, EVENT] = [
  2048, 2112, 2176, 2184, 2192, 2240, 2272,
] as const
const [NS_PER_MS, NS_PER_SECOND] = [1_000_000n, 1_000_000_000n]
const COUNT_BYTES = 8
const UNTOUCHED = 0x7e

/** The set of a program, which has signal 1 at bit 0. */
export const setOf = (...signals: readonly number[]): bigint =>
  signals.reduce((set, signal) => set | (1n << BigInt(signal - 1)), 0n)
/** Two lengths of time in nanoseconds: until a timer is due, and its period. */
export interface Times {
  readonly first: bigint
  readonly period: bigint
}
export const inMs = (first: number, period = 0): Times => ({
  first: BigInt(first) * NS_PER_MS,
  period: BigInt(period) * NS_PER_MS,
})
const LONG_AGO = 1
/** The time of a timer comes while others sleep, and nobody has looked since. */
export function comesDue({ world: { kernel }, task }: Hand, timer: number, at = LONG_AGO): void {
  const row = TIMER_BASE + kernel.fileWord(kernel.file(task.home, timer), F.Target) * Timer.WORDS
  new Float64Array(kernel.memory)[(row + Timer.Due) / 2] = at
}
/** What each event of an `epoll` has, in the order in which they are shown. */
const NEWS = [
  [Ready.In, "in"],
  [Ready.Out, "out"],
  [Ready.Err, "err"],
  [Ready.Hup, "hup"],
  [Ready.End, "end"],
] as const

export class EventProgram extends Program {
  // Numbers

  eventfd(count: number, flags = 0): number | undefined {
    return this.call(PROC, "eventfd", count, flags)
  }
  /** Reads a number of 64 bits. An errno when that fails, and `undefined` when it would wait. */
  take(fd: number): bigint | number | undefined {
    this.list([BUFFER, COUNT_BYTES])
    const errno = this.read(fd)
    return errno === 0 ? this.view.getBigUint64(BUFFER, true) : errno
  }
  add(fd: number, count: bigint): number | undefined {
    this.view.setBigUint64(BUFFER, count, true)
    this.list([BUFFER, COUNT_BYTES])
    return this.write(fd)
  }

  // Timers

  timerfd(clock: number, flags = 0): number | undefined {
    return this.call(PROC, "timerfd_create", clock, flags)
  }
  private putTime(at: number, time: bigint): void {
    this.view.setBigInt64(at, time / NS_PER_SECOND, true)
    this.view.setInt32(at + 8, Number(time % NS_PER_SECOND), true)
  }
  private timeAt(at: number): bigint {
    return (
      this.view.getBigInt64(at, true) * NS_PER_SECOND + BigInt(this.view.getInt32(at + 8, true))
    )
  }
  private timesAt(at: number): Times {
    return { period: this.timeAt(at), first: this.timeAt(at + TIMER_BYTES / 2) }
  }
  setTime(fd: number, times: Times, flags = 0, asksOld = true): number | undefined {
    this.putTime(SETTING, times.period)
    this.putTime(SETTING + TIMER_BYTES / 2, times.first)
    this.bytes.fill(UNTOUCHED, BEFORE, BEFORE + TIMER_BYTES)
    return this.call(PROC, "timerfd_settime", fd, flags, SETTING, asksOld ? BEFORE : 0)
  }
  /** What the timer was set to before the last `setTime`, or is set to by the last `look`. */
  get times(): Times {
    return this.timesAt(BEFORE)
  }
  look(fd: number): number | undefined {
    this.bytes.fill(UNTOUCHED, BEFORE, BEFORE + TIMER_BYTES)
    return this.call(PROC, "timerfd_gettime", fd, BEFORE)
  }

  // Signals

  signalfd(fd: number, signals: bigint, flags = 0): number | undefined {
    this.view.setBigUint64(SET, signals, true)
    return this.call(PROC, "signalfd", fd, SET, flags)
  }
  /** Reads records of signals into this much room, and shows each as signal, code, process and status. */
  takeSignals(fd: number, room = 4 * SIGNAL_RECORD): string | number | undefined {
    this.fill(UNTOUCHED, room)
    this.list([BUFFER, room])
    const errno = this.read(fd)
    if (errno !== 0) return errno
    const { view } = this
    const records = Array.from({ length: this.moved! / SIGNAL_RECORD }, (_, index) => {
      const at = BUFFER + index * SIGNAL_RECORD
      const { Signo, Code, Pid, Status } = SignalRecord
      const words = [Signo, Code, Pid, Status].map((word) => view.getInt32(at + word, true))
      // Whatever else is in the record is 0.
      const rest = this.bytes.slice(at, at + SIGNAL_RECORD)
      for (const word of [Signo, Code, Pid, Status]) rest.fill(0, word, word + 4)
      return words.join(" ") + (rest.some((byte) => byte !== 0) ? " and more" : "")
    })
    return records.join(", ")
  }
  /** Waits for one of these signals, for so long or as long as it takes. */
  sigtimedwait(signals: bigint, ms?: number): number | undefined {
    this.view.setBigUint64(SET, signals, true)
    this.putTime(WAIT, BigInt(Math.round((ms ?? 0) * 1000)) * 1000n)
    this.bytes.fill(UNTOUCHED, TAKEN, INFO + SIGINFO_BYTES)
    const time = ms === undefined ? 0 : WAIT
    return this.call(PROC, "sigtimedwait", SET, TAKEN, INFO, time)
  }
  /** The signal of the last wait, and who sent it: code, process and status. */
  get sender(): string {
    const { view } = this
    const words = [TAKEN, INFO, INFO + 4, INFO + 8, INFO + 12, INFO + 16, INFO + 20]
    return words.map((at) => view.getInt32(at, true)).join(" ")
  }

  // Processes

  pidfd(pid: number, flags = 0): number | undefined {
    return this.call(PROC, "pidfd_open", pid, flags)
  }

  // `epoll`

  epoll(flags = 0): number | undefined {
    return this.call(PROC, "epoll_create1", flags)
  }
  /** The number that comes with an event is the descriptor when nothing else is said. */
  control(
    epoll: number,
    how: Ctl,
    fd: number,
    events: number = Ready.In,
    data = BigInt(fd),
  ): number | undefined {
    this.view.setInt32(EVENT, events, true)
    this.view.setBigUint64(EVENT + 8, data, true)
    return this.call(PROC, "epoll_ctl", epoll, how, fd, how === Ctl.DEL ? 0 : EVENT)
  }
  watch(epoll: number, fd: number, events: number = Ready.In): number | undefined {
    return this.control(epoll, Ctl.ADD, fd, events)
  }
  /** Below 0 it waits for as long as it takes. With a mask the thread has that one meanwhile. */
  wait(epoll: number, ms: number, most = 8, mask?: bigint): number | undefined {
    this.view.setBigUint64(SET, mask ?? 0n, true)
    const time = ms < 0 ? -1n : BigInt(Math.round(ms * 1000)) * 1000n
    this.bytes.fill(UNTOUCHED, ANSWERS, ANSWERS + 64 * EVENT_BYTES)
    return this.call(
      PROC,
      "epoll_pwait",
      epoll,
      ANSWERS,
      most,
      time,
      mask === undefined ? 0 : SET,
      OUT,
    )
  }
  /** The events of the last wait, each with its number. */
  get told(): string {
    const { view } = this
    return Array.from({ length: this.moved ?? 0 }, (_, index) => {
      const at = ANSWERS + index * EVENT_BYTES
      const bits = view.getUint32(at, true)
      const names = NEWS.filter(([bit]) => bits & bit).map(([, name]) => name)
      return `${view.getBigUint64(at + 8, true)} ${names.join("+")}`
    }).join(", ")
  }
}
/** What is told once for each change, and what is told only once. */
export const EDGE = EpollBit.ET
export const ONCE = EpollBit.ONESHOT
