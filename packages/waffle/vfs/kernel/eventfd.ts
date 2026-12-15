import {
  EVENTFD_KNOWN_FLAGS,
  EVENTFD_MAX_COUNT,
  EVENTFD_UINT64_MAX,
  EventfdFlag,
} from "../../core/wasi/event-fd-constants.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { wakeEventWaiters, type EventWaitToken } from "./event-waits.js"

/** Kernel-owned state for one `eventfd(2)` Open File Description. */
export interface EventfdState {
  count: bigint
  readonly semaphore: boolean
  inSeq: number
  outSeq: number
  readonly waiterTokens: Set<EventWaitToken>
  onNotify?: ((mask: number) => void) | undefined
  closed: boolean
}

/** Validate `eventfd(initval, flags)` and construct its initial state. */
export function createEventfdState(initval: number, flags: number): EventfdState {
  if (!Number.isInteger(flags) || (flags & ~EVENTFD_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid eventfd flags")
  }
  return {
    count: BigInt(initval >>> 0),
    semaphore: (flags & EventfdFlag.SEMAPHORE) !== 0,
    inSeq: 0,
    outSeq: 0,
    waiterTokens: new Set(),
    closed: false,
  }
}

/** Non-consuming Linux `eventfd_poll` readiness bitmask. */
export function eventfdPollMask(state: EventfdState): number {
  let mask = 0
  if (state.count > 0n) mask |= PollEvent.POLLIN
  if (state.count < EVENTFD_MAX_COUNT) mask |= PollEvent.POLLOUT
  if (state.count === EVENTFD_UINT64_MAX) mask |= PollEvent.POLLERR
  return mask
}

/**
 * Consume the counter if non-zero (`1n` in semaphore mode, full `count` otherwise).
 * Returns `null` when empty (`EAGAIN`). Wakes blocked writers on success.
 */
export function eventfdTryRead(state: EventfdState): bigint | null {
  if (state.count === 0n) return null
  const value = state.semaphore ? 1n : state.count
  state.count = state.semaphore ? state.count - 1n : 0n
  state.outSeq = (state.outSeq + 1) | 0
  wakeEventWaiters(state.waiterTokens)
  state.onNotify?.(PollEvent.POLLOUT)
  return value
}

/**
 * Add `value` to the counter if it fits without overflowing `UINT64_MAX - 1`.
 * Throws `EINVAL` for `UINT64_MAX`, returns `false` when it would overflow (`EAGAIN`),
 * and wakes blocked readers on success.
 */
export function eventfdTryWrite(state: EventfdState, value: bigint): boolean {
  if (value === EVENTFD_UINT64_MAX) {
    throw new VfsErrnoError(Errno.EINVAL, "eventfd write value UINT64_MAX is invalid")
  }
  if (EVENTFD_UINT64_MAX - state.count <= value) return false
  state.count += value
  if (state.count > 0n) {
    state.inSeq = (state.inSeq + 1) | 0
    wakeEventWaiters(state.waiterTokens)
    state.onNotify?.(PollEvent.POLLIN)
  }
  return true
}

/** Final OFD release hook: wake any remaining waiters and clear the wait queue. */
export function releaseEventfdState(state: EventfdState): void {
  if (state.closed) return
  state.closed = true
  wakeEventWaiters(state.waiterTokens)
  state.waiterTokens.clear()
  state.onNotify?.(PollEvent.POLLHUP)
}
