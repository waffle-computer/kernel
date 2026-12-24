/** The system calls of `epoll`, `eventfd`, `timerfd` and `signalfd`, as docs/host-abi.md has them. */
import { BLOCK, GONE, SignalInfo } from "../abi/calls.ts"
import { type BlockingImport, NO_DEADLINE, Restart, type Seat } from "../abi/placement.ts"
import { EBADF, EFAULT, EINTR, EINVAL, EPERM, type Guest } from "../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { ofShared } from "../combined/kernel/clock.ts"
import { F } from "../combined/kernel/layout.ts"
import type { AddedImport } from "../combined/modules.ts"
import type { Task } from "../combined/task.ts"
import { Ctl, Epolls } from "./kernel/epoll.ts"
import { Events, SignalFiles, takeSignal, TimerClock, Timers, type TimerSetting } from "./kernel/events.ts"
import { Kind } from "./kernel/kinds.ts"
import { ProcessFiles } from "./kernel/process-files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"

/** How `eventfd`, `timerfd_create`, `signalfd` and `epoll_create1` make a descriptor. */
export enum Flag {
  CLOEXEC = 1,
  NONBLOCK = 2,
  SEMAPHORE = 4,
}
/** `struct epoll_event`, `struct itimerspec`, and what `sigtimedwait` tells. */
export const EVENT_BYTES = 16
export const TIMER_BYTES = 32
export const SIGINFO_BYTES = 24
const MASK_BYTES = 8
/** How `timerfd_settime` takes its time. */
export enum TimerFlag {
  ABSTIME = 1,
  CANCEL_ON_SET = 2,
}
/** Clocks that programs name only here. The first goes on like the monotonic one, and the others would wake a computer. */
export enum TimerClockName {
  BOOTTIME = 7,
  REALTIME_ALARM = 8,
  BOOTTIME_ALARM = 9,
}
const ALARMS: readonly number[] = [TimerClockName.REALTIME_ALARM, TimerClockName.BOOTTIME_ALARM]
/** Preview 1 has no file type for these. */
const FT_UNKNOWN = 0
const NS_PER_MS = 1e6
const MS_PER_S = 1000
const NS_PER_S = 1e9
/** SIGKILL and SIGSTOP. A guest's mask starts at bit 0, and the tables have each signal at the bit of its number. */
const UNCATCHABLE = (1 << 9) | (1 << 19)
const toBits = (set: bigint): number => (Number(set & 0x7fffffffn) << 1) & ~UNCATCHABLE

export interface EventTables {
  readonly events: Events
  readonly timers: Timers
  readonly signals: SignalFiles
  readonly epolls: Epolls
  readonly processes: ProcessFiles
}
export const eventTables = (kernel: Kernel): EventTables => ({ events: new Events(kernel), timers: new Timers(kernel), signals: new SignalFiles(kernel), epolls: new Epolls(kernel), processes: new ProcessFiles(kernel) })

export function addEventCalls(calls: CombinedCalls, { events, timers, signals }: EventTables): void {
  calls.added[Kind.EVENT] = {
    type: FT_UNKNOWN,
    read: (p, file, into, nonblock) => events.read(p.slot, file, nonblock, into),
    write: (p, file, from, nonblock) => events.write(p.slot, file, nonblock, from),
  }
  calls.added[Kind.TIMER] = {
    type: FT_UNKNOWN,
    read: (p, file, into, nonblock) => timers.read(p.slot, file, nonblock, into, (moment) => void (p.deadline = ofShared(moment))),
    write: () => -EINVAL,
  }
  calls.added[Kind.SIGNAL] = { type: FT_UNKNOWN, read: (p, file, into, nonblock) => signals.read(p.slot, file, nonblock, into), write: () => -EINVAL }
  for (const kind of [Kind.EPOLL, Kind.PROCESS]) calls.added[kind] = { type: FT_UNKNOWN, read: () => -EINVAL, write: () => -EINVAL }
}

/** Milliseconds, or -1 when it is no time. */
function readSpec(view: DataView, at: number): number {
  const seconds = Number(view.getBigInt64(at, true))
  const ns = view.getInt32(at + 8, true)
  return seconds < 0 || ns < 0 || ns >= NS_PER_S ? -1 : seconds * MS_PER_S + ns / NS_PER_MS
}
function writeSpec(view: DataView, at: number, ms: number): void {
  const ns = Math.round(ms * NS_PER_MS)
  view.setBigInt64(at, BigInt(Math.floor(ns / NS_PER_S)), true)
  view.setInt32(at + 8, ns % NS_PER_S, true)
  view.setInt32(at + 12, 0, true)
}

export function eventImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, { events, timers, signals, epolls, processes }: EventTables): Record<string, AddedImport> {
  const { kernel } = calls
  const setting: TimerSetting = { left: 0, period: 0 }
  /** The open file behind a descriptor, if it is of this kind. */
  const fileOf = (fd: number, kind: Kind): number => {
    const file = calls.fileOf(seat.proc, fd)
    if (file < 0) return -EBADF
    return kernel.fileWord(file, F.Kind) === (kind as number) ? file : -EINVAL
  }
  const writeSetting = (at: number): void => {
    writeSpec(guest.view, at, setting.period)
    // Never zero while it is set, because that would say that it is off.
    writeSpec(guest.view, at + TIMER_BYTES / 2, setting.left === 0 ? 0 : Math.max(1 / NS_PER_MS, setting.left))
  }

  // The arguments of the `epoll_pwait` that waits. A handler may make another one.
  const wait = { epoll: 0, events: 0, most: 0, timeout: 0n, mask: 0, count: 0 }
  seat.notes.push({
    putAside() {
      const kept = { ...wait }
      return () => void Object.assign(wait, kept)
    },
    forget() {},
  })
  function epollWait(): number {
    const { epoll, most, timeout, mask, count } = wait
    if (most <= 0) return -EINVAL
    if (!guest.holds(wait.events, most * EVENT_BYTES) || !guest.holds(count, 4) || (mask && !guest.holds(mask, MASK_BYTES))) return -EFAULT
    if (seat.deadline === NO_DEADLINE) seat.deadline = timeout < 0n ? Infinity : performance.now() + Number(timeout) / NS_PER_MS
    if (mask) calls.maskDuring(seat.proc, guest.view.getBigUint64(mask, true))
    const { view } = guest
    const result = epolls.waitOn(seat.proc.slot, calls.fileOf(seat.proc, epoll), most, performance.now() >= seat.deadline, (index, bits, low, high) => {
      const at = wait.events + index * EVENT_BYTES
      view.setUint32(at, bits, true)
      view.setUint32(at + 4, 0, true)
      view.setInt32(at + 8, low, true)
      view.setInt32(at + 12, high, true)
    })
    // A signal that only this mask lets through is seen before the end of the time, also when there is none.
    if (result === 0 && mask && calls.deliverable(seat.proc)) return BLOCK
    if (result === BLOCK) {
      seat.proc.deadline = Math.min(seat.deadline, ofShared(kernel.soonest))
      return BLOCK
    }
    return endWait(result)
  }
  function endWait(result: number): number {
    seat.deadline = NO_DEADLINE
    // A signal that only this mask kept out can end the process now, and then nobody hears the result.
    if (wait.mask && calls.endSuspend(seat.proc) === GONE) return GONE
    if (result < 0) return result
    guest.view.setInt32(wait.count, result, true)
    return 0
  }
  const epollPwait: BlockingImport = {
    arity: 0,
    call: epollWait,
    restart: Restart.NOHAND,
    holdsBack: () =>
      wait.mask !== 0 && calls.wouldHoldBack(seat.proc) && guest.holds(wait.mask, MASK_BYTES) && calls.wouldHoldBack(seat.proc, guest.view.getBigUint64(wait.mask, true)),
    interrupted: () => endWait(-EINTR),
    wide: {
      signature: "iiiIii",
      keep(epoll: number, at: number, most: number, timeout: bigint, mask: number, count: number): void {
        Object.assign(wait, { epoll, events: at >>> 0, most, timeout, mask: mask >>> 0, count: count >>> 0 })
      },
    },
  }

  const info = new SignalInfo()
  /** A signal that ends the wait is one of the set, or one with a handler that is let through. */
  function signalWait(set: number, signalAt: number, infoAt: number, timeAt: number): number {
    set >>>= 0
    signalAt >>>= 0
    infoAt >>>= 0
    timeAt >>>= 0
    if (!set || !signalAt || !guest.holds(set, MASK_BYTES) || !guest.holds(signalAt, 4)) return -EFAULT
    if (!guest.holds(infoAt, SIGINFO_BYTES) || !guest.holds(timeAt, TIMER_BYTES / 2)) return -EFAULT
    const most = timeAt ? readSpec(guest.view, timeAt) : Infinity
    if (most < 0) return -EINVAL
    if (seat.deadline === NO_DEADLINE) seat.deadline = performance.now() + most
    const signal = takeSignal(kernel, seat.proc.slot, toBits(guest.view.getBigUint64(set, true)), performance.now() >= seat.deadline)
    if (signal === BLOCK) {
      seat.proc.deadline = seat.deadline
      return BLOCK
    }
    seat.deadline = NO_DEADLINE
    if (signal < 0) return signal
    const { view } = guest
    view.setInt32(signalAt, signal, true)
    if (!infoAt) return 0
    calls.describeSignal(seat.proc, signal, info)
    guest.bytes.fill(0, infoAt, infoAt + SIGINFO_BYTES)
    view.setInt32(infoAt, info.code, true)
    view.setInt32(infoAt + 4, info.pid, true)
    view.setInt32(infoAt + 8, info.status, true)
    return 0
  }

  return {
    "runtime_proc.sigtimedwait": {
      arity: 4,
      call: signalWait,
      restart: Restart.NOHAND,
      interrupted() {
        seat.deadline = NO_DEADLINE
        return -EINTR
      },
    },
    "runtime_proc.eventfd": (value: number, flags: number) =>
      flags & ~(Flag.CLOEXEC | Flag.NONBLOCK | Flag.SEMAPHORE) ? -EINVAL : events.create(seat.proc.home, value, (flags & Flag.SEMAPHORE) !== 0, (flags & Flag.NONBLOCK) !== 0, (flags & Flag.CLOEXEC) !== 0),
    "runtime_proc.timerfd_create": (clock: number, flags: number) => {
      if (ALARMS.includes(clock)) return -EPERM
      if (flags & ~(Flag.CLOEXEC | Flag.NONBLOCK)) return -EINVAL
      if (clock !== (TimerClock.REALTIME as number) && clock !== (TimerClock.MONOTONIC as number) && clock !== (TimerClockName.BOOTTIME as number)) return -EINVAL
      return timers.create(seat.proc.home, clock === (TimerClock.REALTIME as number) ? TimerClock.REALTIME : TimerClock.MONOTONIC, (flags & Flag.NONBLOCK) !== 0, (flags & Flag.CLOEXEC) !== 0)
    },
    "runtime_proc.timerfd_settime": (fd: number, flags: number, next: number, old: number) => {
      next >>>= 0
      old >>>= 0
      const file = fileOf(fd, Kind.TIMER)
      if (file < 0) return file
      if (!guest.holds(next, TIMER_BYTES) || (old && !guest.holds(old, TIMER_BYTES))) return -EFAULT
      const { view } = guest
      const period = readSpec(view, next)
      const first = readSpec(view, next + TIMER_BYTES / 2)
      if (flags & ~(TimerFlag.ABSTIME | TimerFlag.CANCEL_ON_SET) || period < 0 || first < 0) return -EINVAL
      timers.settime(file, first, (flags & TimerFlag.ABSTIME) !== 0, period, setting)
      if (old) writeSetting(old)
      return 0
    },
    "runtime_proc.timerfd_gettime": (fd: number, out: number) => {
      const file = fileOf(fd, Kind.TIMER)
      if (file < 0) return file
      if (!guest.holds(out >>> 0, TIMER_BYTES)) return -EFAULT
      timers.gettime(file, setting)
      writeSetting(out >>> 0)
      return 0
    },
    "runtime_proc.signalfd": (fd: number, mask: number, flags: number) => {
      if (flags & ~(Flag.CLOEXEC | Flag.NONBLOCK)) return -EINVAL
      if (!guest.holds(mask >>> 0, MASK_BYTES)) return -EFAULT
      const bits = toBits(guest.view.getBigUint64(mask >>> 0, true))
      if (fd === -1) return signals.create(seat.proc.home, bits, (flags & Flag.NONBLOCK) !== 0, (flags & Flag.CLOEXEC) !== 0)
      const file = fileOf(fd, Kind.SIGNAL)
      if (file < 0) return file
      signals.change(file, bits)
      return fd
    },
    "runtime_proc.pidfd_open": (pid: number, flags: number) => (flags & ~Flag.NONBLOCK ? -EINVAL : processes.create(seat.proc.home, pid, flags !== 0)),
    "runtime_proc.epoll_create1": (flags: number) => (flags & ~Flag.CLOEXEC ? -EINVAL : epolls.create(seat.proc.home, (flags & Flag.CLOEXEC) !== 0)),
    "runtime_proc.epoll_ctl": (epoll: number, op: number, fd: number, event: number) => {
      event >>>= 0
      if (op === Ctl.DEL) return epolls.control(seat.proc.home, epoll, op, fd, 0, 0, 0)
      if (!guest.holds(event, EVENT_BYTES)) return -EFAULT
      const { view } = guest
      return epolls.control(seat.proc.home, epoll, op, fd, view.getInt32(event, true), view.getInt32(event + 8, true), view.getInt32(event + 12, true))
    },
    "runtime_proc.epoll_pwait": epollPwait,
  }
}
