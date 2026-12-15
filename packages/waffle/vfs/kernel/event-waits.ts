/**
 * One lane-scoped event wait registration enrolled on an event FD (`eventfd`, `timerfd`,
 * `signalfd`, or `epoll`). Bound to its owning attachment so forced `retireLaneState()`
 * drains every token automatically and delayed wakes never touch a detached lane's slot.
 */
export interface EventWaitToken {
  readonly laneId: number
  readonly tokenId: number
  wake(): void
}

/** Notify every enrolled waiter token on an event FD without mutating the set during iteration. */
export function wakeEventWaiters(tokens: ReadonlySet<EventWaitToken>): void {
  if (tokens.size === 0) return
  for (const token of Array.from(tokens)) {
    token.wake()
  }
}
