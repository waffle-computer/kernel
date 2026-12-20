const MIN_LIFETIME_MS = 1

export interface PendingWaitOptions {
  readonly signal?: AbortSignal
  readonly deadlineMs?: number
}

export interface PendingRunOptions extends PendingWaitOptions {
  readonly defaultLifetimeMs: number
  readonly label: string
  readonly onIdle?: () => void
}

interface PendingWaiter<T> {
  resolve(value: T): void
  reject(error: unknown): void
  cleanup(): void
}

interface ActiveWork<T> {
  readonly controller: AbortController
  readonly waiters: Set<PendingWaiter<T>>
  readonly timer: ReturnType<typeof setTimeout>
  expired: boolean
}

function clampLifetimeMs(ms: number): number {
  if (!Number.isFinite(ms) || ms < MIN_LIFETIME_MS) return MIN_LIFETIME_MS
  return Math.ceil(ms)
}

/**
 * Single-flight pending work slot with bounded producer lifetime, per-waiter cancellation and
 * timeout detachment, immediate zero-waiter producer abort/detach, and late-completion guards.
 */
export class BoundedPendingSlot<T> {
  private active?: ActiveWork<T>
  private disposed = false

  get hasActive(): boolean {
    return this.active !== undefined
  }

  run(
    start: (signal: AbortSignal, isCurrent: () => boolean) => Promise<T>,
    options: PendingRunOptions,
    onCommit?: (value: T) => void,
  ): Promise<T> {
    if (this.disposed) return Promise.reject(new Error(`${options.label} is disposed`))
    if (options.signal?.aborted) return Promise.reject(new Error(`${options.label} cancelled`))
    const lifetimeMs = clampLifetimeMs(options.deadlineMs ?? options.defaultLifetimeMs)
    const entry = this.active ?? this.spawn(start, lifetimeMs, options, onCommit)
    return this.attachWaiter(entry, options)
  }

  dispose(label: string): void {
    this.disposed = true
    const entry = this.active
    if (!entry) return
    this.detachEntry(entry)
    this.failWaiters(entry, new Error(`${label} disposed`))
  }

  private spawn(
    start: (signal: AbortSignal, isCurrent: () => boolean) => Promise<T>,
    lifetimeMs: number,
    options: PendingRunOptions,
    onCommit?: (value: T) => void,
  ): ActiveWork<T> {
    const controller = new AbortController()
    const waiters = new Set<PendingWaiter<T>>()
    const entry: ActiveWork<T> = {
      controller,
      waiters,
      expired: false,
      timer: setTimeout(() => {
        if (this.active !== entry || entry.expired) return
        this.detachEntry(entry, options.onIdle)
        this.failWaiters(entry, new Error(`${options.label} timed out`))
      }, lifetimeMs),
    }
    this.active = entry
    const isCurrent = () => !this.disposed && !entry.expired && this.active === entry
    Promise.resolve()
      .then(() => start(controller.signal, isCurrent))
      .then(
        (value) => this.finishSuccess(entry, value, onCommit, options.onIdle),
        (error) => this.finishFailure(entry, error, options.onIdle),
      )
    return entry
  }

  private finishSuccess(
    entry: ActiveWork<T>,
    value: T,
    onCommit: ((value: T) => void) | undefined,
    onIdle: (() => void) | undefined,
  ): void {
    if (this.disposed || entry.expired || this.active !== entry) return
    clearTimeout(entry.timer)
    this.active = undefined
    try {
      onCommit?.(value)
    } catch (error) {
      this.failWaiters(entry, error)
      onIdle?.()
      return
    }
    const snapshot = Array.from(entry.waiters)
    entry.waiters.clear()
    for (const waiter of snapshot) {
      waiter.cleanup()
      waiter.resolve(value)
    }
    onIdle?.()
  }

  private finishFailure(
    entry: ActiveWork<T>,
    error: unknown,
    onIdle: (() => void) | undefined,
  ): void {
    if (entry.expired || this.active !== entry) return
    clearTimeout(entry.timer)
    this.active = undefined
    this.failWaiters(entry, error)
    onIdle?.()
  }

  private detachEntry(entry: ActiveWork<T>, onIdle?: () => void): void {
    entry.expired = true
    clearTimeout(entry.timer)
    if (this.active === entry) this.active = undefined
    entry.controller.abort()
    onIdle?.()
  }

  private failWaiters(entry: ActiveWork<T>, error: unknown): void {
    const snapshot = Array.from(entry.waiters)
    entry.waiters.clear()
    for (const waiter of snapshot) {
      waiter.cleanup()
      waiter.reject(error)
    }
  }

  private detachWaiter(
    entry: ActiveWork<T>,
    waiter: PendingWaiter<T>,
    reason: Error,
    onIdle?: () => void,
  ): void {
    if (!entry.waiters.delete(waiter)) return
    waiter.cleanup()
    if (entry.waiters.size === 0 && this.active === entry) {
      this.detachEntry(entry, onIdle)
    }
    waiter.reject(reason)
  }

  private attachWaiter(entry: ActiveWork<T>, options: PendingRunOptions): Promise<T> {
    const { signal, deadlineMs, label, onIdle } = options
    const deferred = Promise.withResolvers<T>()
    let waiterTimer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => this.detachWaiter(entry, waiter, new Error(`${label} cancelled`), onIdle)
    const waiter: PendingWaiter<T> = {
      resolve: deferred.resolve,
      reject: deferred.reject,
      cleanup() {
        if (waiterTimer !== undefined) clearTimeout(waiterTimer)
        waiterTimer = undefined
        signal?.removeEventListener("abort", onAbort)
      },
    }
    entry.waiters.add(waiter)
    signal?.addEventListener("abort", onAbort, { once: true })
    if (deadlineMs !== undefined) {
      const onTimeout = () =>
        this.detachWaiter(entry, waiter, new Error(`${label} timed out`), onIdle)
      waiterTimer = setTimeout(onTimeout, clampLifetimeMs(deadlineMs))
    }
    return deferred.promise
  }
}
