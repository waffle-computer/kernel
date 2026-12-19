/** The time the waits for threads and their Workers run on; tests drive it by hand. */
export interface ThreadImageClock {
  now(): number
  /** Run `fire` once after `ms`; the returned function cancels it. */
  after(ms: number, fire: () => void): () => void
}

export const HOST_CLOCK: ThreadImageClock = {
  now: () => performance.now(),
  after(ms, fire) {
    const timer = setTimeout(fire, ms)
    return () => clearTimeout(timer)
  },
}

/** For a timer that only frees memory, which must not keep a Bun or Node process alive. */
export const IDLE_CLOCK: ThreadImageClock = {
  now: HOST_CLOCK.now,
  after(ms, fire) {
    const timer = setTimeout(fire, ms)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearTimeout(timer)
  },
}
