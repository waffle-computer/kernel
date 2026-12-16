import {
  CLOCK_MONOTONIC,
  CLOCK_REALTIME,
  monotonicOriginNs,
  nowNs,
} from "../../core/wasi/constants.js"
import {
  TIMERFD_CREATE_KNOWN_FLAGS,
  TIMERFD_SETTIME_KNOWN_FLAGS,
  TimerfdClockId,
  TimerfdSettimeFlag,
} from "../../core/wasi/event-fd-constants.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import {
  computePeriodicAdvance,
  nextChunkDelayMs,
  nsToTimespec,
  translateMonoNs,
  validateItimerspec,
  type ItimerspecParts,
} from "../../core/wasi/timer-math.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { wakeEventWaiters, type EventWaitToken } from "./event-waits.js"

type TimerfdHandle = ReturnType<typeof setTimeout>

export interface TimerfdClockHooks {
  readonly nowNs: (clockId: typeof CLOCK_REALTIME | typeof CLOCK_MONOTONIC) => bigint
  readonly monotonicOriginNs: () => bigint
  readonly setTimer: (cb: () => void, ms: number) => TimerfdHandle
  readonly clearTimer: (handle: TimerfdHandle) => void
}

const defaultTimerfdClockHooks: TimerfdClockHooks = {
  nowNs: (clockId) => nowNs(clockId),
  monotonicOriginNs,
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (handle) => clearTimeout(handle),
}

/** Kernel-owned state for one `timerfd(2)` Open File Description. */
export interface TimerfdState {
  readonly clockId: typeof CLOCK_REALTIME | typeof CLOCK_MONOTONIC
  armed: boolean
  expired: boolean
  deadlineNs: bigint
  intervalNs: bigint
  ticks: bigint
  inSeq: number
  armGen: number
  handle: TimerfdHandle | null
  readonly waiterTokens: Set<EventWaitToken>
  readonly clock: TimerfdClockHooks
  onNotify?: ((mask: number) => void) | undefined
  closed: boolean
}

function resolveTimerfdClock(rawClockId: number): typeof CLOCK_REALTIME | typeof CLOCK_MONOTONIC {
  if (rawClockId === TimerfdClockId.REALTIME) return CLOCK_REALTIME
  if (rawClockId === TimerfdClockId.MONOTONIC || rawClockId === TimerfdClockId.BOOTTIME) {
    return CLOCK_MONOTONIC
  }
  if (
    rawClockId === TimerfdClockId.REALTIME_ALARM ||
    rawClockId === TimerfdClockId.BOOTTIME_ALARM
  ) {
    throw new VfsErrnoError(Errno.EPERM, "Alarm timerfd clocks require CAP_WAKE_ALARM")
  }
  throw new VfsErrnoError(Errno.EINVAL, `Unsupported timerfd clock ${rawClockId}`)
}

/** Validate `timerfd_create(clockid, flags)` and construct its initial state. */
export function createTimerfdState(
  rawClockId: number,
  flags: number,
  clock: TimerfdClockHooks = defaultTimerfdClockHooks,
): TimerfdState {
  if (!Number.isInteger(flags) || (flags & ~TIMERFD_CREATE_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid timerfd_create flags")
  }
  const clockId = resolveTimerfdClock(rawClockId)
  return {
    clockId,
    armed: false,
    expired: false,
    deadlineNs: 0n,
    intervalNs: 0n,
    ticks: 0n,
    inSeq: 0,
    armGen: 0,
    handle: null,
    waiterTokens: new Set(),
    clock,
    closed: false,
  }
}

function cancelTimerHandle(timer: TimerfdState): void {
  if (timer.handle === null) return
  const handle = timer.handle
  timer.handle = null
  timer.clock.clearTimer(handle)
}

function scheduleTimerfd(timer: TimerfdState, now: bigint): void {
  if (timer.closed || !timer.armed || timer.expired) return
  cancelTimerHandle(timer)
  const delayMs = nextChunkDelayMs(timer.deadlineNs - now)
  const armGen = timer.armGen
  timer.handle = timer.clock.setTimer(() => {
    if (timer.closed || !timer.armed || timer.expired || timer.armGen !== armGen) return
    timer.handle = null
    const firedNow = timer.clock.nowNs(timer.clockId)
    if (firedNow < timer.deadlineNs) {
      scheduleTimerfd(timer, firedNow)
      return
    }
    expireIfDue(timer, firedNow)
  }, delayMs)
}

/**
 * Phase 1 (idempotent first-expiry transition, shared by the host callback and ALL observations):
 * invalidates any pending timeout, marks `expired = true`, increments `ticks += 1n`, bumps
 * `inSeq`, and wakes waiters. Strict no-op once `timer.expired === true`.
 */
function expireIfDue(timer: TimerfdState, now: bigint): boolean {
  if (timer.closed || !timer.armed || timer.expired || now < timer.deadlineNs) return false
  timer.armGen = (timer.armGen + 1) | 0
  cancelTimerHandle(timer)
  timer.expired = true
  timer.ticks += 1n
  timer.inSeq = (timer.inSeq + 1) | 0
  wakeEventWaiters(timer.waiterTokens)
  timer.onNotify?.(PollEvent.POLLIN)
  return true
}

/**
 * Phase 2 (called ONLY by `read`, `gettime`, and `settime` `old_value` — NEVER by `poll`/`epoll`):
 * advances a periodic timer past all elapsed intervals and optionally schedules ONE chunked
 * `setTimeout` for the next future deadline.
 */
function advancePeriodic(timer: TimerfdState, now: bigint, rearm: boolean): void {
  expireIfDue(timer, now)
  if (!timer.armed || !timer.expired || timer.intervalNs === 0n) return
  const { extraTicks, nextDeadlineNs } = computePeriodicAdvance(
    timer.deadlineNs,
    timer.intervalNs,
    now,
  )
  timer.ticks += extraTicks
  timer.deadlineNs = nextDeadlineNs
  timer.expired = false
  if (rearm) scheduleTimerfd(timer, now)
}

function snapshotTimerSpec(timer: TimerfdState, now: bigint): ItimerspecParts {
  const iv = nsToTimespec(timer.intervalNs)
  if (!timer.armed) {
    return { intervalSec: iv.sec, intervalNsec: iv.nsec, valueSec: 0n, valueNsec: 0 }
  }
  const remainingNs = timer.deadlineNs > now ? timer.deadlineNs - now : 0n
  const val = nsToTimespec(remainingNs)
  return {
    intervalSec: iv.sec,
    intervalNsec: iv.nsec,
    valueSec: val.sec,
    valueNsec: val.nsec,
  }
}

/** Arm, reprogram, or disarm `timer` and return its previous `{ interval, remaining }`. */
export function timerfdSettime(
  timer: TimerfdState,
  flags: number,
  next: ItimerspecParts,
  callerMonoOriginNs: bigint,
): ItimerspecParts {
  if (!Number.isInteger(flags) || (flags & ~TIMERFD_SETTIME_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid timerfd_settime flags")
  }
  const validated = validateItimerspec(next)
  if (validated === null) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid timerfd itimerspec")
  }
  const now = timer.clock.nowNs(timer.clockId)
  // Compute old_value after advancing any overdue periodic expirations, BEFORE cancelling.
  advancePeriodic(timer, now, false)
  const previous = snapshotTimerSpec(timer, now)

  timer.armGen = (timer.armGen + 1) | 0
  cancelTimerHandle(timer)
  timer.ticks = 0n
  timer.expired = false

  if (validated.valueNs === 0n) {
    timer.armed = false
    timer.deadlineNs = 0n
    timer.intervalNs = validated.intervalNs
    return previous
  }

  const isAbstime = (flags & TimerfdSettimeFlag.ABSTIME) !== 0
  let deadlineNs: bigint
  if (isAbstime) {
    deadlineNs =
      timer.clockId === CLOCK_MONOTONIC
        ? translateMonoNs(validated.valueNs, callerMonoOriginNs, timer.clock.monotonicOriginNs())
        : validated.valueNs
  } else {
    deadlineNs = now + validated.valueNs
  }

  timer.armed = true
  timer.deadlineNs = deadlineNs
  timer.intervalNs = validated.intervalNs
  if (isAbstime && deadlineNs <= now) {
    expireIfDue(timer, now)
  } else {
    scheduleTimerfd(timer, now)
  }
  return previous
}

/** Read current `{ interval, remaining }`, advancing overdue periodic expirations and re-arming. */
export function timerfdGettime(timer: TimerfdState): ItimerspecParts {
  const now = timer.clock.nowNs(timer.clockId)
  advancePeriodic(timer, now, true)
  return snapshotTimerSpec(timer, now)
}

/**
 * Attempt to read accumulated expiration ticks. Advances periodic timers, preserves and clears
 * `ticks`, disarms ONLY one-shot timers (`intervalNs === 0n`), and returns `null` if zero.
 */
export function timerfdTryRead(timer: TimerfdState): bigint | null {
  const now = timer.clock.nowNs(timer.clockId)
  advancePeriodic(timer, now, true)
  if (timer.ticks === 0n) return null
  const count = timer.ticks
  timer.ticks = 0n
  timer.expired = false
  if (timer.intervalNs === 0n) {
    timer.armed = false
    timer.deadlineNs = 0n
  }
  return count
}

/** Non-consuming Linux `timerfd_poll`: runs ONLY `expireIfDue` (never `advancePeriodic`). */
export function timerfdPollMask(timer: TimerfdState): number {
  expireIfDue(timer, timer.clock.nowNs(timer.clockId))
  return timer.ticks > 0n ? PollEvent.POLLIN : 0
}

/** Final OFD release hook: invalidate generation, cancel pending host timeout, clear waiters. */
export function releaseTimerfdState(timer: TimerfdState): void {
  if (timer.closed) return
  timer.closed = true
  timer.armGen = (timer.armGen + 1) | 0
  cancelTimerHandle(timer)
  timer.armed = false
  timer.expired = false
  wakeEventWaiters(timer.waiterTokens)
  timer.waiterTokens.clear()
  timer.onNotify?.(PollEvent.POLLHUP)
}
