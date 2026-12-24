/** `timerfd` in the small kernels of `../world.ts`. TypeScript makes and sets the timers in both versions. */
import {
  addEventCalls,
  eventImports,
  type EventTables,
} from "../../../kernel/core-ts/terminals/event-calls.ts"
import { modules } from "../../../kernel/core-ts/combined/modules.ts"
import { sharedNow } from "../../../kernel/core-ts/combined/kernel/clock.ts"
import { Events, SignalFiles, Timers } from "../../../kernel/core-ts/terminals/kernel/events.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { epollsOf } from "./watching.ts"

const TIMER_CLOCK = 0

const tablesOf = ({ kernel }: Hand["world"]["calls"]): EventTables => ({
  timers: new Timers(kernel),
  events: new Events(kernel),
  signals: new SignalFiles(kernel),
  epolls: epollsOf(kernel),
})
/** The programs of these small kernels have the calls of `event-calls.ts` too, for whoever imports this. */
modules.imports.push((seat, guest, calls) => eventImports(seat, guest, calls, tablesOf(calls)))

export class Timing {
  private readonly timers: Timers
  constructor(private readonly h: Hand) {
    const { calls } = h.world
    const tables = tablesOf(calls)
    this.timers = tables.timers
    addEventCalls(calls, tables)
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
