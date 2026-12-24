/** `timerfd` in the small kernels of `../world.ts`. TypeScript makes and sets the timers in both versions. */
import { addEventCalls } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { sharedNow } from "../../../kernel/core-ts/combined/kernel/clock.ts"
import { Events, SignalFiles, Timers } from "../../../kernel/core-ts/terminals/kernel/events.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { epollsOf } from "./watching.ts"

const TIMER_CLOCK = 0

export class Timing {
  private readonly timers: Timers
  constructor(private readonly h: Hand) {
    const { kernel, calls } = h.world
    this.timers = new Timers(kernel)
    addEventCalls(calls, {
      timers: this.timers,
      events: new Events(kernel),
      signals: new SignalFiles(kernel),
      epolls: epollsOf(kernel),
    })
  }
  create(nonblock = false): number {
    const fd = this.timers.create(this.h.task.slot, TIMER_CLOCK, nonblock, false)
    if (fd < 0) throw new Error(`timer: ${fd}`)
    return fd
  }
  /** `from` milliseconds from now on it is due, and then after each period. With neither it is off. */
  set(fd: number, from: number | undefined, period = 0): void {
    const file = this.h.world.kernel.file(this.h.task.home, fd)
    const old = { left: 0, period: 0 }
    const due = from === undefined ? 0 : sharedNow() + from
    this.timers.settime(file, due, true, period, old)
  }
}
