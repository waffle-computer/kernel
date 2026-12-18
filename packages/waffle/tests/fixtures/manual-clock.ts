import type { ThreadImageClock } from "../../browser/process-broker/threads/images.js"

/** A clock the test moves by hand: a wait expires only when the test advances past it. */
export function manualClock() {
  let now = 0
  let nextId = 0
  const timers = new Map<number, { readonly at: number; readonly fire: () => void }>()
  const clock: ThreadImageClock = {
    now: () => now,
    after(ms, fire) {
      const id = nextId++
      timers.set(id, { at: now + ms, fire })
      return () => timers.delete(id)
    },
  }
  /** Move time forward by `ms`, firing each timer that comes due, earliest first. */
  function advance(ms: number): void {
    now += ms
    const due = Array.from(timers).filter(([, timer]) => timer.at <= now)
    due.sort(([, a], [, b]) => a.at - b.at)
    for (const [id, timer] of due) if (timers.delete(id)) timer.fire()
  }
  return { clock, advance, pending: () => timers.size }
}
