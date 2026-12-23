/** Counts the Workers and timers that a page has. */
export interface Counting {
  /** Those that nobody has ended, and timers that are still to come. */
  readonly left: { readonly workers: number; readonly timers: number }
  /** Does something whose own timers do not count. */
  unseen<T>(work: () => Promise<T>): Promise<T>
  /** The page has its own `Worker` and timers again. */
  stop(): void
}

export function count(): Counting {
  const { Worker, setTimeout, clearTimeout } = globalThis
  const workers = new Set<Worker>()
  const timers = new Set<unknown>()
  class CountedWorker extends Worker {
    constructor(...given: ConstructorParameters<typeof Worker>) {
      super(...given)
      workers.add(this)
    }
    override terminate(): void {
      workers.delete(this)
      super.terminate()
    }
  }
  const setCounted = (work: (...given: unknown[]) => void, ms?: number, ...given: unknown[]) => {
    const timer: unknown = setTimeout(() => {
      timers.delete(timer)
      work(...given)
    }, ms)
    timers.add(timer)
    return timer
  }
  const clearCounted = (timer?: number): void => {
    timers.delete(timer)
    clearTimeout(timer)
  }
  const start = (): void =>
    void Object.assign(globalThis, {
      Worker: CountedWorker,
      setTimeout: setCounted,
      clearTimeout: clearCounted,
    })
  const stop = (): void => void Object.assign(globalThis, { Worker, setTimeout, clearTimeout })
  start()
  return {
    get left() {
      return { workers: workers.size, timers: timers.size }
    },
    unseen(work) {
      stop()
      // Its timers begin at once.
      const done = work()
      start()
      return done
    },
    stop,
  }
}
