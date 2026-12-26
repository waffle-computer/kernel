/** `eventfd`, `timerfd` and `signalfd`: numbers that programs read and wait for like files. */
import { ofWall, sharedNow, toShared } from "../../../../store/clock.ts"
import { FROM_THREAD } from "../../combined/calls.ts"
import { codeOf, valueOf } from "../../combined/kernel/child-status.ts"
import { type FileType, type Kernel, Ready } from "../../combined/kernel/kernel.ts"
import { Access, Errno, F, FD_CLOEXEC, FILE_ACCESS, G, P, PROC_BASE } from "../../combined/kernel/layout.ts"
import { newFileFor } from "./epoll.ts"
import { Kind, NONBLOCK } from "./kinds.ts"
import { Event as V, EVENT_BASE, MAX_EVENTS, MAX_SIGNAL_FILES, MAX_TIMERS, MOST_TICKS, SIGNAL_BASE, SignalFile as S, Timer as M, TIMER_BASE } from "./rows.ts"

const READ_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
export const COUNT_BYTES = 8
const HIGH = 2 ** 32
/** The counter may be one less than all bits set. */
const HIGHEST = 0xffff_ffff

export const flagsOf = (nonblock: boolean): number => READ_WRITE | (nonblock ? NONBLOCK : 0)
/** The first free row of a table. */
function freeRow(kernel: Kernel, base: number, size: number, count: number): number {
  for (let object = 0; object < count; object++) if (!kernel.words[base + object * size]) return object
  return -1
}
/** Claims a row, empty but for its state. */
export function claim(kernel: Kernel, base: number, size: number, count: number): number {
  const object = freeRow(kernel, base, size, count)
  if (object < 0) return object
  const row = base + object * size
  kernel.clear(row + 1, row + size)
  kernel.set(row, 1)
  return object
}

export class Events implements FileType {
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.EVENT] = this
  }
  private row(file: number): number {
    return EVENT_BASE + this.kernel.fileWord(file, F.Target) * V.WORDS
  }
  create(slot: number, value: number, semaphore: boolean, nonblock: boolean, cloexec: boolean): number {
    const { kernel } = this
    return kernel.update(() => {
      const event = claim(kernel, EVENT_BASE, V.WORDS, MAX_EVENTS)
      if (event < 0) return -Errno.NFILE
      const row = EVENT_BASE + event * V.WORDS
      kernel.words[row + V.Low] = value
      kernel.words[row + V.Semaphore] = semaphore ? 1 : 0
      return newFileFor(kernel, slot, Kind.EVENT, event, flagsOf(nonblock), cloexec ? FD_CLOEXEC : 0)
    })
  }
  closed(file: number): void {
    this.kernel.set(this.row(file), 0)
  }
  private set(row: number, high: number, low: number): void {
    this.kernel.set(row + V.High, high)
    this.kernel.set(row + V.Low, low)
  }
  read(slot: number, file: number, nonblock: boolean, into: Uint8Array): number {
    if (into.length < COUNT_BYTES) return -Errno.INVAL
    const { kernel } = this
    return kernel.update(() => {
      const row = this.row(file)
      const low = kernel.words[row + V.Low]! >>> 0
      const high = kernel.words[row + V.High]! >>> 0
      if (low === 0 && high === 0) return nonblock ? -Errno.AGAIN : kernel.waitOn(slot, row + V.ReadWait)
      const view = new DataView(into.buffer, into.byteOffset)
      if (kernel.words[row + V.Semaphore]) {
        view.setBigUint64(0, 1n, true)
        this.set(row, low === 0 ? high - 1 : high, low - 1)
      } else {
        view.setUint32(0, low, true)
        view.setUint32(4, high, true)
        this.set(row, 0, 0)
      }
      kernel.wakeWaiters(row + V.WriteWait)
      return COUNT_BYTES
    })
  }
  write(slot: number, file: number, nonblock: boolean, from: Uint8Array): number {
    if (from.length !== COUNT_BYTES) return -Errno.INVAL
    const { kernel } = this
    const view = new DataView(from.buffer, from.byteOffset)
    const addLow = view.getUint32(0, true)
    const addHigh = view.getUint32(4, true)
    if (addLow === HIGHEST && addHigh === HIGHEST) return -Errno.INVAL
    return kernel.update(() => {
      const row = this.row(file)
      const low = (kernel.words[row + V.Low]! >>> 0) + addLow
      const high = (kernel.words[row + V.High]! >>> 0) + addHigh + (low >= HIGH ? 1 : 0)
      if (high >= HIGH || (high === HIGHEST && low % HIGH === HIGHEST)) return nonblock ? -Errno.AGAIN : kernel.waitOn(slot, row + V.WriteWait)
      this.set(row, high, low % HIGH)
      if (addLow || addHigh) kernel.wakeWaiters(row + V.ReadWait)
      return COUNT_BYTES
    })
  }
  readiness(file: number, want: number): number {
    const row = this.row(file)
    const low = this.kernel.words[row + V.Low]! >>> 0
    const high = this.kernel.words[row + V.High]! >>> 0
    const isFull = high === HIGHEST && low >= HIGHEST - 1
    return (want & Access.Read && low + high > 0 ? Ready.In : 0) | (want & Access.Write && !isFull ? Ready.Out : 0)
  }
  watch(file: number, want: number, on: (list: number) => void): void {
    if (want & Access.Read) on(this.row(file) + V.ReadWait)
    if (want & Access.Write) on(this.row(file) + V.WriteWait)
  }
}

export interface TimerSetting {
  /** Milliseconds until it is due, or 0 when it is off, and its period or 0. */
  left: number
  period: number
}
export enum TimerClock {
  REALTIME = 0,
  MONOTONIC = 1,
}
/** A timer that goes on has at least 1 ns left, also when its next moment is rounded to this one. None is left when it is off. */
const LEAST_LEFT = 1e-6
export class Timers implements FileType {
  private readonly doubles: Float64Array
  /** Which change has asked last whether a timer is due, and when. All of that change sees the same moment, so no timer comes due in the middle. */
  private asked = 0
  private askedAt = 0
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.TIMER] = this
    this.doubles = new Float64Array(kernel.memory)
  }
  private row(file: number): number {
    return TIMER_BASE + this.kernel.fileWord(file, F.Target) * M.WORDS
  }
  private double(at: number): number {
    return this.doubles[at >> 1]!
  }
  /** Changes both words of a double, so that it can be taken back. */
  private setDouble(at: number, value: number): void {
    scratch[0] = value
    this.kernel.set(at, halves[0]!)
    this.kernel.set(at + 1, halves[1]!)
  }
  create(slot: number, clock: TimerClock, nonblock: boolean, cloexec: boolean): number {
    const { kernel } = this
    return kernel.update(() => {
      const timer = claim(kernel, TIMER_BASE, M.WORDS, MAX_TIMERS)
      if (timer < 0) return -Errno.NFILE
      kernel.words[TIMER_BASE + timer * M.WORDS + M.Clock] = clock
      return newFileFor(kernel, slot, Kind.TIMER, timer, flagsOf(nonblock), cloexec ? FD_CLOEXEC : 0)
    })
  }
  closed(file: number): void {
    this.kernel.set(this.row(file), 0)
  }
  /** When the timer's own clock says `ms`, as `sharedNow` counts. */
  private momentOf(row: number, ms: number): number {
    return this.kernel.words[row + M.Clock] === (TimerClock.REALTIME as number) ? toShared(ofWall(ms)) : ms
  }
  /** `first` is from now on, or a moment of the timer's clock. Answers what was set before in `old`. */
  settime(file: number, first: number, absolute: boolean, period: number, old: TimerSetting): number {
    const { kernel } = this
    return kernel.update(() => {
      const row = this.row(file)
      this.gettimeIn(row, old)
      this.setDouble(row + M.Due, first === 0 ? 0 : absolute ? this.momentOf(row, first) : sharedNow() + first)
      this.setDouble(row + M.Period, period)
      kernel.set(row + M.Ticks, 0)
      // Whoever sleeps until the old moment has to look at the new one.
      kernel.wakeWaiters(row + M.Wait)
      return 0
    })
  }
  gettime(file: number, now: TimerSetting): void {
    this.kernel.update(() => this.gettimeIn(this.row(file), now))
  }
  private gettimeIn(row: number, out: TimerSetting): void {
    // One look at the clock for both. With a second one, a moment that comes between them would leave nothing.
    const now = sharedNow()
    this.catchUp(row, now)
    const due = this.double(row + M.Due)
    out.left = due === 0 ? 0 : Math.max(LEAST_LEFT, due - now)
    out.period = this.double(row + M.Period)
  }
  /** How many moments have passed that nobody has counted yet. */
  private passed(row: number, now: number): number {
    const due = this.double(row + M.Due)
    if (due === 0 || now < due) return 0
    const period = this.double(row + M.Period)
    return period > 0 ? Math.floor((now - due) / period) + 1 : 1
  }
  /** Notes `ticks` for the next `read`, now that so many moments more are counted, and tells the others. */
  private count(row: number, passed: number, ticks: number): void {
    const { kernel } = this
    kernel.set(row + M.Ticks, ticks)
    if (passed === 0) return
    const period = this.double(row + M.Period)
    this.setDouble(row + M.Due, period > 0 ? this.double(row + M.Due) + passed * period : 0)
    kernel.wakeWaiters(row + M.Wait)
  }
  /**
   * Counts the moments that have passed, as many as there is room for. The first who comes by does it. The others stay behind `Due` for
   * the next `read`, and nobody is told of them.
   */
  private catchUp(row: number, now: number): void {
    const ticks = this.kernel.words[row + M.Ticks]!
    const passed = Math.min(this.passed(row, now), MOST_TICKS - (ticks & MOST_TICKS))
    if (passed > 0) this.count(row, passed, ticks + passed)
  }
  /** When the next one is due, or Infinity. */
  private nextOf(row: number): number {
    return this.double(row + M.Due) || Infinity
  }
  /** `until` is told when to look again. */
  read(slot: number, file: number, nonblock: boolean, into: Uint8Array, until: (moment: number) => void): number {
    if (into.length < COUNT_BYTES) return -Errno.INVAL
    const { kernel } = this
    return kernel.update(() => {
      const row = this.row(file)
      const passed = this.passed(row, sharedNow())
      const ticks = (kernel.words[row + M.Ticks]! & MOST_TICKS) + passed
      if (ticks > 0) {
        new DataView(into.buffer, into.byteOffset).setBigUint64(0, BigInt(ticks), true)
        this.count(row, passed, 0)
        return COUNT_BYTES
      }
      if (nonblock) return -Errno.AGAIN
      until(this.nextOf(row))
      return kernel.waitOn(slot, row + M.Wait)
    })
  }
  readiness(file: number, want: number): number {
    if (!(want & Access.Read)) return 0
    const row = this.row(file)
    this.catchUp(row, this.momentOfAsking())
    if (this.kernel.words[row + M.Ticks]! > 0) return Ready.In
    this.kernel.soonest = Math.min(this.kernel.soonest, this.nextOf(row))
    return 0
  }
  private momentOfAsking(): number {
    if (this.asked !== this.kernel.asking) {
      this.asked = this.kernel.asking
      this.askedAt = sharedNow()
    }
    return this.askedAt
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    on(this.row(file) + M.Wait)
  }
}
const scratch = new Float64Array(1)
const halves = new Int32Array(scratch.buffer)

/** What a `read` of a `signalfd` brings for each signal: `struct signalfd_siginfo`. */
export const SIGNAL_RECORD = 128
export enum SignalRecord {
  Signo = 0,
  Code = 8,
  Pid = 12,
  Status = 40,
}
const CHILD = 17
/** `sigtimedwait`: takes the lowest signal of a set, whether it is blocked or has a handler. */
export function takeSignal(kernel: Kernel, slot: number, set: number, isLast: boolean): number {
  return kernel.update(() => {
    const signals = kernel.waitingSignals(slot) & set
    if (signals === 0) return isLast ? -Errno.AGAIN : kernel.block(slot)
    const signal = 31 - Math.clz32(signals & -signals)
    kernel.takeSignal(slot, signal)
    return signal
  })
}

export class SignalFiles implements FileType {
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.SIGNAL] = this
  }
  private row(file: number): number {
    return SIGNAL_BASE + this.kernel.fileWord(file, F.Target) * S.WORDS
  }
  create(slot: number, mask: number, nonblock: boolean, cloexec: boolean): number {
    const { kernel } = this
    return kernel.update(() => {
      const object = claim(kernel, SIGNAL_BASE, S.WORDS, MAX_SIGNAL_FILES)
      if (object < 0) return -Errno.NFILE
      kernel.words[SIGNAL_BASE + object * S.WORDS + S.Mask] = mask
      if (object >= kernel.words[G.SignalFileHigh]!) kernel.set(G.SignalFileHigh, object + 1)
      return newFileFor(kernel, slot, Kind.SIGNAL, object, flagsOf(nonblock), cloexec ? FD_CLOEXEC : 0)
    })
  }
  change(file: number, mask: number): void {
    this.kernel.update(() => {
      this.kernel.set(this.row(file) + S.Mask, mask)
      this.kernel.wakeWaiters(this.row(file) + S.Wait)
    })
  }
  closed(file: number): void {
    this.kernel.set(this.row(file), 0)
  }
  private waiting(file: number, slot: number): number {
    return this.kernel.waitingSignals(slot) & this.kernel.words[this.row(file) + S.Mask]!
  }
  read(slot: number, file: number, nonblock: boolean, into: Uint8Array): number {
    if (into.length < SIGNAL_RECORD) return -Errno.INVAL
    const { kernel } = this
    return kernel.update(() => {
      const { words } = kernel
      const row = PROC_BASE + kernel.homeOf(slot) * P.WORDS
      let at = 0
      for (let signals = this.waiting(file, slot); signals !== 0 && at + SIGNAL_RECORD <= into.length; signals &= signals - 1, at += SIGNAL_RECORD) {
        const signal = 31 - Math.clz32(signals & -signals)
        kernel.takeSignal(slot, signal)
        const view = new DataView(into.buffer, into.byteOffset + at, SIGNAL_RECORD)
        for (let word = 0; word < SIGNAL_RECORD; word += 4) view.setUint32(word, 0, true)
        view.setUint32(SignalRecord.Signo, signal, true)
        if (kernel.isFromThread) {
          view.setInt32(SignalRecord.Code, FROM_THREAD, true)
          view.setInt32(SignalRecord.Pid, words[row + P.Pid]!, true)
          continue
        }
        if (signal !== CHILD) continue
        const status = words[row + P.ChildStatus]!
        view.setInt32(SignalRecord.Code, codeOf(status), true)
        view.setInt32(SignalRecord.Pid, words[row + P.ChildPid]!, true)
        view.setInt32(SignalRecord.Status, valueOf(status), true)
      }
      if (at > 0) return at
      // A signal wakes its process also when it is blocked, so this needs no list. The list is for a change of the mask.
      return nonblock ? -Errno.AGAIN : kernel.waitOn(slot, this.row(file) + S.Wait)
    })
  }
  readiness(file: number, want: number, slot: number): number {
    return want & Access.Read && this.waiting(file, slot) !== 0 ? Ready.In : 0
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    on(this.row(file) + S.Wait)
  }
}
