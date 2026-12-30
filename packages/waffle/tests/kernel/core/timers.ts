/** `timerfd` for the tests of other calls. Each of these is a call of whoever has the turn, so it does the same in either core. */
import { Clock } from "../../../kernel/abi/wire.ts"
import { sharedNow } from "../../../store/clock.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Flag, TimerFlag } from "../../../kernel/tables/events.ts"
import "./eventful.ts"

const NS_PER_MS = 1_000_000
const NS_PER_SECOND = 1_000_000_000n

/** What `timerfd_settime` reads: the period, and then the moment. Each is seconds and the nanoseconds that are left. */
function settingOf(due: number, period: number): Uint8Array {
  const words = [period, due].flatMap((ms) => {
    const time = BigInt(Math.round(ms * NS_PER_MS))
    return [time / NS_PER_SECOND, time % NS_PER_SECOND]
  })
  return new Uint8Array(BigInt64Array.from(words).buffer)
}

export class Timing {
  constructor(private readonly h: Hand) {}
  create(nonblock = false): number {
    const { task, world } = this.h
    const flags = nonblock ? Flag.NONBLOCK : 0
    const fd = world.by.call(task, "timerfd_create", Clock.MONOTONIC, flags)
    if (fd < 0) throw new Error(`timer: ${fd}`)
    return fd
  }
  /** `from` milliseconds from now on it is due, and then after each period. With neither it is off. */
  set(fd: number, from: number | undefined, period = 0): void {
    const { task, world } = this.h
    const setting = settingOf(from === undefined ? 0 : sharedNow() + from, period)
    const errno = world.by.call(task, "timerfd_settime", fd, TimerFlag.ABSTIME, setting, null)
    if (errno < 0) throw new Error(`timer ${fd}: ${errno}`)
  }
}
