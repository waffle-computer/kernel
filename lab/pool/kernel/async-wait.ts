// Waiting for a shared word without blocking the thread.
//
// WebKit sometimes never settles an `Atomics.waitAsync`: the value has changed, the promise stays
// pending, and one more notify does not help. So every wait also ends with a shared timer, and the
// caller looks at the word again. A blocking `Atomics.wait` does not have this problem.

/** As in production (`proc/owner/wake.ts`). */
const RECHECK_MS = 250

export class AsyncWait {
  private armed: { readonly seen: number; readonly settled: Promise<unknown> } | undefined
  private tick: Promise<void> | undefined

  constructor(
    private readonly words: Int32Array,
    private readonly at: number,
  ) {}

  /** Resolves when the word may no longer be `seen`. The caller has to look. */
  async changed(seen: number): Promise<void> {
    const armed = this.arm(seen)
    if (!armed) return
    const late = await Promise.race([armed.then(() => false), this.nextTick().then(() => true)])
    if (!late) this.armed = undefined
  }

  /** One pending wait per value, so that an idle Worker does not collect them. */
  private arm(seen: number): Promise<unknown> | undefined {
    if (this.armed?.seen === seen && Atomics.load(this.words, this.at) === seen) return this.armed.settled
    const waiting = Atomics.waitAsync(this.words, this.at, seen)
    if (!waiting.async) return undefined
    this.armed = { seen, settled: waiting.value }
    return waiting.value
  }

  /** One timer for all waits of the next quarter second, so that a wake-up costs no timer. */
  private nextTick(): Promise<void> {
    this.tick ??= new Promise((resolve) =>
      setTimeout(() => {
        this.tick = undefined
        resolve()
      }, RECHECK_MS),
    )
    return this.tick
  }
}
