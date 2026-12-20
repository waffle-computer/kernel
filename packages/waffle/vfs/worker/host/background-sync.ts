/** Idle quiet window before an automatic background sync runs. */
export const BG_SYNC_DEBOUNCE_MS = 40

/** Maximum wait from the first dirty change in a window before an attempt becomes due. */
export const BG_SYNC_MAX_WAIT_MS = 5_000

/** Initial delay before retrying a failed background commit when idle. */
export const FIRST_COMMIT_RETRY_MS = 1_000

/** Longest delay an idle failed-commit retry backs off to. */
export const MAX_COMMIT_RETRY_MS = 30_000

const COMMIT_RETRY_BACKOFF_FACTOR = 2

const TimerKind = Object.freeze({
  NONE: "none",
  NORMAL: "normal",
  RETRY: "retry",
} as const)
type TimerKind = (typeof TimerKind)[keyof typeof TimerKind]

/** Monotonic clock and one-shot timer source for background sync scheduling. */
export interface BackgroundSyncClock {
  now(): number
  /** Run `fire` once after `delayMs`; the returned function cancels it. */
  after(delayMs: number, fire: () => void): () => void
}

const HOST_BACKGROUND_SYNC_CLOCK: BackgroundSyncClock = {
  now: () => performance.now(),
  after(delayMs, fire) {
    const timer = setTimeout(fire, delayMs)
    return () => clearTimeout(timer)
  },
}

/** Kernel Worker callbacks that the background sync scheduler drives. */
interface BackgroundSyncHost {
  canSync(): boolean
  isParked(): boolean
  hasPendingDiskWrites(): boolean
  hasUnsavedDisks(): boolean
  syncAll(): Promise<unknown>
  retryCommits(): Promise<void>
}

function targetWakeAt(firstDirtyAt: number, lastDirtyAt: number): number {
  return Math.min(lastDirtyAt + BG_SYNC_DEBOUNCE_MS, firstDirtyAt + BG_SYNC_MAX_WAIT_MS)
}

/**
 * Bounded-window background sync scheduler for the VFS Kernel Worker.
 *
 * Uses one monotonic clock and one timer. Ordinary changes open a window bounded by
 * `min(lastDirtyAt + 40 ms, firstDirtyAt + 5,000 ms)` and keep any earlier or due armed wake so
 * continuous writes under a timer floor cannot starve background saves. Failed-commit retry
 * backoff remains separate from the dirty window timestamps.
 */
export class BackgroundSyncScheduler {
  private readonly clock: BackgroundSyncClock
  private disposed = false
  private firstDirtyAt: number | undefined
  private lastDirtyAt: number | undefined
  private timerKind: TimerKind = TimerKind.NONE
  private cancelTimer: (() => void) | undefined
  private armedWakeAt: number | undefined
  private timerGen = 0
  private attemptGen = 0

  constructor(
    private readonly host: BackgroundSyncHost,
    clock: BackgroundSyncClock = HOST_BACKGROUND_SYNC_CLOCK,
  ) {
    this.clock = clock
  }

  /** Record an accepted namespace change and ensure a bounded background wake is armed. */
  noteChange(): void {
    if (this.disposed || !this.host.canSync()) return
    if (this.host.isParked()) {
      this.cancelArmedTimer()
      this.clearWindow()
      return
    }
    const now = this.clock.now()
    const first = this.firstDirtyAt ?? now
    this.firstDirtyAt = first
    this.lastDirtyAt = now
    const target = targetWakeAt(first, now)
    if (this.timerKind === TimerKind.RETRY) this.cancelArmedTimer()
    if (this.timerKind === TimerKind.NORMAL) {
      if (this.keepsArmedWake(now, target)) return
      this.cancelArmedTimer()
    }
    this.armNormal(now, target)
  }

  /** Storage parked: drop pre-park timer, window, and any superseded in-flight retry follow-up. */
  onParked(): void {
    this.attemptGen++
    this.cancelArmedTimer()
    this.clearWindow()
  }

  /** Storage reattached: schedule uncommitted disk writes from memory, or any pending retries. */
  onReattached(): void {
    if (this.disposed || !this.host.canSync() || this.host.isParked()) return
    if (this.host.hasPendingDiskWrites()) {
      this.noteChange()
      return
    }
    this.scheduleCommitRetry(FIRST_COMMIT_RETRY_MS)
  }

  /** Disposal: cancel any armed timer and discard pending window and attempt state. */
  dispose(): void {
    this.disposed = true
    this.attemptGen++
    this.cancelArmedTimer()
    this.clearWindow()
  }

  private keepsArmedWake(now: number, target: number): boolean {
    if (this.armedWakeAt === undefined) return false
    return this.armedWakeAt <= target || this.armedWakeAt <= now
  }

  private armNormal(now: number, target: number): void {
    const delayMs = Math.max(0, target - now)
    const gen = ++this.timerGen
    this.timerKind = TimerKind.NORMAL
    this.armedWakeAt = now + delayMs
    this.cancelTimer = this.clock.after(delayMs, () => this.onNormalWake(gen))
  }

  private onNormalWake(gen: number): void {
    if (gen !== this.timerGen) return
    this.clearArmedTimerFields()
    if (this.disposed || !this.host.canSync() || this.host.isParked()) {
      this.clearWindow()
      return
    }
    if (this.firstDirtyAt === undefined || this.lastDirtyAt === undefined) return
    const target = targetWakeAt(this.firstDirtyAt, this.lastDirtyAt)
    const now = this.clock.now()
    if (target - now > 0) {
      this.armNormal(now, target)
      return
    }
    // Consume the window before `syncAll` so changes arriving during the call start a fresh one.
    this.clearWindow()
    const attempt = ++this.attemptGen
    const afterSync = () => {
      if (attempt !== this.attemptGen) return
      this.scheduleCommitRetry(FIRST_COMMIT_RETRY_MS)
    }
    void this.host.syncAll().then(afterSync, afterSync)
  }

  private scheduleCommitRetry(delayMs: number): void {
    if (
      this.disposed ||
      this.timerKind !== TimerKind.NONE ||
      this.firstDirtyAt !== undefined ||
      this.host.isParked() ||
      !this.host.hasUnsavedDisks()
    ) {
      return
    }
    const gen = ++this.timerGen
    this.timerKind = TimerKind.RETRY
    this.armedWakeAt = this.clock.now() + delayMs
    this.cancelTimer = this.clock.after(delayMs, () => this.onRetryWake(gen, delayMs))
  }

  private onRetryWake(gen: number, delayMs: number): void {
    if (gen !== this.timerGen) return
    this.clearArmedTimerFields()
    if (this.disposed || this.host.isParked() || !this.host.hasUnsavedDisks()) return
    const attempt = ++this.attemptGen
    const next = Math.min(COMMIT_RETRY_BACKOFF_FACTOR * delayMs, MAX_COMMIT_RETRY_MS)
    const afterRetry = () => {
      if (attempt !== this.attemptGen) return
      this.scheduleCommitRetry(next)
    }
    void this.host.retryCommits().then(afterRetry, afterRetry)
  }

  private clearArmedTimerFields(): void {
    this.cancelTimer = undefined
    this.timerKind = TimerKind.NONE
    this.armedWakeAt = undefined
  }

  private cancelArmedTimer(): void {
    const cancel = this.cancelTimer
    this.timerGen++
    this.clearArmedTimerFields()
    cancel?.()
  }

  private clearWindow(): void {
    this.firstDirtyAt = undefined
    this.lastDirtyAt = undefined
  }
}
