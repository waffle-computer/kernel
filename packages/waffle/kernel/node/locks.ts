/**
 * The locks by which a page and its Workers tell who is alive, for Node and Bun. The kernel takes a free lock as proof that its
 * holder is gone, so a thread's locks are free once the thread has ended, and not before. Bun has no Web Locks. In Node those of
 * an ended thread stay taken until somebody makes another request, so whoever waits may wait for good.
 */
import type { Locks } from "../../store/disk/web-locks.ts"

export interface Wish {
  readonly lock: string
  readonly isShared: boolean
  /** Whoever has this wants an answer at once, also when the lock is taken. */
  readonly ifAvailable: boolean
}
/** Asks for a lock. `answer` is called once, with whether it was given. What this answers gives the lock back, or takes the wish back. */
export type Ask = (wish: Wish, answer: (isGiven: boolean) => void) => () => void

interface Waiting extends Wish {
  isHeld: boolean
  readonly answer: (isGiven: boolean) => void
}

/** All locks of one page and its Workers. The page has it, and the threads ask there. */
export class LockTable {
  /** For each lock those who have it, and behind them those who wait, in the order in which they came. */
  private readonly lines = new Map<string, readonly Waiting[]>()

  readonly ask: Ask = (wish, answer) => {
    const own: Waiting = { ...wish, answer, isHeld: false }
    const line = this.lines.get(wish.lock) ?? []
    if (wish.ifAvailable && !isNext(own, line)) {
      answer(false)
      return () => {}
    }
    this.lines.set(wish.lock, line.concat(own))
    this.serve(wish.lock)
    return () => this.leave(own)
  }
  private leave(own: Waiting): void {
    const line = this.lines.get(own.lock) ?? []
    const rest = line.filter((one) => one !== own)
    if (rest.length === line.length) return
    if (rest.length === 0) return void this.lines.delete(own.lock)
    this.lines.set(own.lock, rest)
    this.serve(own.lock)
  }
  private serve(lock: string): void {
    const line = this.lines.get(lock) ?? []
    for (const [at, one] of line.entries()) {
      if (one.isHeld) continue
      if (!isNext(one, line.slice(0, at))) return
      one.isHeld = true
      one.answer(true)
    }
  }
}
/** Nobody passes one who came before, so those who share a lock can't keep it from one who wants it alone. */
const isNext = ({ isShared }: Wish, before: readonly Waiting[]): boolean =>
  before.every((one) => one.isHeld && one.isShared && isShared)

/** What a browser has as `navigator.locks`, as far as the kernel uses it. */
export const locksFrom = (ask: Ask): Locks => ({
  async request<T>(
    name: string,
    { mode = "exclusive", ifAvailable = false, signal }: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    signal?.throwIfAborted()
    const answer = Promise.withResolvers<boolean>()
    const leave = ask({ lock: name, isShared: mode === "shared", ifAvailable }, answer.resolve)
    const giveUp = (): void => answer.reject(signal!.reason)
    signal?.addEventListener("abort", giveUp, { once: true })
    try {
      const isGiven = await answer.promise
      signal?.removeEventListener("abort", giveUp)
      return await use(isGiven ? { name, mode } : null)
    } finally {
      leave()
    }
  },
})
