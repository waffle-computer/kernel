/**
 * A page that nobody looks at. A browser runs its timers once a second, and Chromium after five minutes once a minute. Messages, and
 * changes of shared memory that somebody waits for, arrive at once.
 */
const start = globalThis.setTimeout
const stop = globalThis.clearTimeout
/** For what isn't the page's, such as a played disk Worker: a hidden page doesn't slow down its Workers. */
export const ofWorker = (work: () => void, ms: number): void => void start(work, ms).unref()
const pause = (ms: number): Promise<void> => new Promise((resolve) => void start(resolve, ms))

/** So many looks, each a millisecond apart, at a page for which nothing is on its way, before it counts as asleep. */
const QUIET_LOOKS = 40
const MOST_SECONDS = 400

export class HiddenPage {
  private readonly held = new Map<unknown, () => void>()
  private readonly before = globalThis.document
  constructor() {
    const { held } = this
    const hold = (work: (...given: unknown[]) => void, _ms?: number, ...given: unknown[]) => {
      const timer = { unref: () => timer, ref: () => timer }
      held.set(timer, () => work(...given))
      return timer
    }
    globalThis.setTimeout = hold as unknown as typeof setTimeout
    globalThis.clearTimeout = ((timer: never) => {
      if (!held.delete(timer)) stop(timer)
    }) as typeof clearTimeout
    globalThis.document = Object.assign(new EventTarget(), { hidden: true }) as never
  }
  /** All timers that were set by now are due. */
  private second(): void {
    const due = Array.from(this.held.values())
    this.held.clear()
    for (const work of due) work()
  }
  end(): void {
    globalThis.setTimeout = start
    globalThis.clearTimeout = stop
    globalThis.document = this.before
    this.second()
  }
  /** How many seconds a page has to be hidden until this call is over. While `isComing`, it gets all the time that it wants. Rejects as the call does. */
  async secondsFor(call: () => Promise<unknown>, isComing = (): boolean => false): Promise<number> {
    let isOver = false
    const over = (): void => void (isOver = true)
    const work = call()
    work.then(over, over)
    for (let seconds = 0; seconds <= MOST_SECONDS; seconds++) {
      for (let quiet = 0; quiet < QUIET_LOOKS && !isOver; quiet = isComing() ? 0 : quiet + 1)
        await pause(1)
      if (isOver) {
        await work
        return seconds
      }
      this.second()
    }
    return Infinity
  }
}
