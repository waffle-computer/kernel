import { PRESSURE_SAVE_BLOCKS } from "../../diskfs/commit/write-pressure.js"
import type { AcceptedWritePressure } from "../../shared/engine-sync.js"
import type { CommitReceipt, SyncResult } from "../../types.js"

/** Idle quiet window before an automatic background sync runs. */
export const BG_SYNC_DEBOUNCE_MS = 40

/** Maximum wait from the first dirty change in a window before an attempt becomes due. */
export const BG_SYNC_MAX_WAIT_MS = 5_000

/** Initial delay before retrying a failed background commit when idle. */
export const FIRST_COMMIT_RETRY_MS = 1_000

/** Longest delay an idle failed-commit retry backs off to. */
export const MAX_COMMIT_RETRY_MS = 30_000

const COMMIT_RETRY_BACKOFF_FACTOR = 2

const AutoSyncKind = Object.freeze({
  NORMAL: "normal",
  RETRY: "retry",
  PRESSURE: "pressure",
} as const)
type AutoSyncKind = (typeof AutoSyncKind)[keyof typeof AutoSyncKind]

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

/** Driver surface observed by per-driver background scheduling. */
export interface BackgroundSyncDriver {
  readonly awaitsRetry: boolean
  readonly hasPendingWrites: boolean
  readonly isHolding: boolean
  isWorkingEpoch(epoch: Promise<CommitReceipt>): boolean
}

/** Kernel Worker callbacks that the per-driver background sync scheduler drives. */
interface BackgroundSyncHost<D extends BackgroundSyncDriver> {
  canSync(): boolean
  isParked(): boolean
  isOwnedDriver(driver: D): boolean
  ownedDrivers(): readonly D[]
  syncDriver(driver: D): Promise<SyncResult | undefined>
  syncPressureEpoch(
    driver: D,
    targetEpoch: Promise<CommitReceipt>,
  ): Promise<CommitReceipt | undefined>
}

interface DriverSyncState {
  firstDirtyAt: number | undefined
  lastDirtyAt: number | undefined
  retryAt: number | undefined
  retryDelayMs: number
  inFlightAuto: boolean
  attemptGen: number
  pendingPressureEpoch: Promise<CommitReceipt> | undefined
}

function isIdleState(state: DriverSyncState): boolean {
  return (
    !state.inFlightAuto &&
    state.firstDirtyAt === undefined &&
    state.retryAt === undefined &&
    state.pendingPressureEpoch === undefined
  )
}

/**
 * Per-driver bounded-window and write-pressure background sync scheduler for the VFS Kernel Worker.
 *
 * Uses one monotonic clock and one shared wake timer armed for the earliest due driver. Dirty
 * windows, accepted-write pressure eligibility, retry backoff, and in-flight automatic attempts
 * are associated with the original driver object reference so work on one disk never disturbs
 * retry backoff or state on another disk or a replacement mounted under the same volume ID.
 */
export class BackgroundSyncScheduler<D extends BackgroundSyncDriver> {
  private readonly clock: BackgroundSyncClock
  private readonly drivers = new Map<D, DriverSyncState>()
  private disposed = false
  private shuttingDown = false
  /** The drivers that had their last retry since shutdown began. */
  private readonly lastRetries = new Set<D>()
  private cancelTimer: (() => void) | undefined
  private armedWakeAt: number | undefined
  private timerGen = 0

  constructor(
    private readonly host: BackgroundSyncHost<D>,
    clock: BackgroundSyncClock = HOST_BACKGROUND_SYNC_CLOCK,
  ) {
    this.clock = clock
  }

  /** Record an accepted mutation (and optional buffered-write pressure sample) on `driver`. */
  noteChange(driver: D, mayFreeRoom = true, writePressure?: AcceptedWritePressure): void {
    if (this.disposed || !this.host.canSync()) return
    if (this.host.isParked()) {
      this.cancelArmedTimer()
      return
    }
    if (!this.host.isOwnedDriver(driver) || driver.isHolding) return
    const state = this.stateFor(driver)
    if (this.tryHandleWritePressure(driver, state, writePressure)) return
    if (driver.awaitsRetry && !mayFreeRoom) {
      this.keepMetadataUnderRetry(driver, state)
      return
    }
    const now = this.clock.now()
    state.firstDirtyAt = state.firstDirtyAt ?? now
    state.lastDirtyAt = now
    if (state.retryAt !== undefined) {
      state.retryAt = undefined
      state.retryDelayMs = FIRST_COMMIT_RETRY_MS
    }
    this.reconcileTimer()
  }

  /** Forget an unmounted/closed driver eagerly so its reference and timer never linger. */
  forgetDriver(driver: D): void {
    const state = this.drivers.get(driver)
    if (!state) return
    state.attemptGen++
    this.drivers.delete(driver)
    this.reconcileTimer()
  }

  /** Storage parked: drop pre-park timer, per-driver windows, pressure signals, and in-flight follow-ups. */
  onParked(): void {
    for (const state of this.drivers.values()) state.attemptGen++
    this.drivers.clear()
    this.cancelArmedTimer()
  }

  /** Storage reattached (or park aborted): schedule each owned driver's pending writes or retries. */
  onReattached(): void {
    if (this.disposed || !this.host.canSync() || this.host.isParked()) return
    const now = this.clock.now()
    for (const driver of this.host.ownedDrivers()) {
      if (driver.isHolding) continue
      if (driver.awaitsRetry) {
        const state = this.stateFor(driver)
        state.retryDelayMs = FIRST_COMMIT_RETRY_MS
        this.scheduleRetry(driver, state, now)
        continue
      }
      if (driver.hasPendingWrites) this.noteChange(driver, true)
    }
    this.reconcileTimer()
  }

  /**
   * Shutdown began. From here on a disk with writes saves without the usual delay, and one waiting
   * to retry a failed save tries now, since its release may never come if another disk is stuck.
   * Each disk retries once from here on. More could go on as long as saves fail, and the page would
   * take their storage calls for progress. Release saves the rest.
   * Disposal calls this again after the page's first request, which gives no disk another retry.
   */
  beginShutdown(): void {
    this.shuttingDown = true
    const now = this.clock.now()
    for (const state of this.drivers.values()) {
      if (state.retryAt !== undefined) state.retryAt = now
    }
    this.reconcileTimer()
  }

  /** Disposal: cancel the armed timer and discard all pending per-driver state. */
  dispose(): void {
    this.disposed = true
    for (const state of this.drivers.values()) state.attemptGen++
    this.drivers.clear()
    this.cancelArmedTimer()
  }

  /** When a disk with writes is due: at once from shutdown on, which a delay could outlast. */
  private targetWakeAt(firstDirtyAt: number, lastDirtyAt: number): number {
    if (this.shuttingDown) return firstDirtyAt
    return Math.min(lastDirtyAt + BG_SYNC_DEBOUNCE_MS, firstDirtyAt + BG_SYNC_MAX_WAIT_MS)
  }

  private tryHandleWritePressure(
    driver: D,
    state: DriverSyncState,
    writePressure: AcceptedWritePressure | undefined,
  ): boolean {
    if (!writePressure || writePressure.unfrozenBlocks < PRESSURE_SAVE_BLOCKS) return false
    if (driver.awaitsRetry) return false
    if (state.inFlightAuto) {
      state.pendingPressureEpoch = writePressure.epoch
      state.firstDirtyAt = undefined
      state.lastDirtyAt = undefined
      this.reconcileTimer()
      return true
    }
    state.firstDirtyAt = undefined
    state.lastDirtyAt = undefined
    state.retryAt = undefined
    state.pendingPressureEpoch = undefined
    this.reconcileTimer()
    this.startPressureSync(driver, state, writePressure.epoch)
    return true
  }

  private keepMetadataUnderRetry(driver: D, state: DriverSyncState): void {
    if (!state.inFlightAuto && state.retryAt === undefined && state.firstDirtyAt === undefined) {
      this.scheduleRetry(driver, state, this.clock.now())
    }
    this.reconcileTimer()
  }

  private scheduleRetry(driver: D, state: DriverSyncState, now: number): void {
    if (!this.shuttingDown) {
      state.retryAt = now + state.retryDelayMs
      return
    }
    // A longer wait could outlast the page's, also after a retry that ran when shutdown began.
    if (!this.lastRetries.has(driver)) state.retryAt = now + FIRST_COMMIT_RETRY_MS
  }

  private stateFor(driver: D): DriverSyncState {
    const existing = this.drivers.get(driver)
    if (existing) return existing
    const created: DriverSyncState = {
      firstDirtyAt: undefined,
      lastDirtyAt: undefined,
      retryAt: undefined,
      retryDelayMs: FIRST_COMMIT_RETRY_MS,
      inFlightAuto: false,
      attemptGen: 0,
      pendingPressureEpoch: undefined,
    }
    this.drivers.set(driver, created)
    return created
  }

  private pruneIfIdle(driver: D, state: DriverSyncState): void {
    if (isIdleState(state)) this.drivers.delete(driver)
  }

  private pruneUnownedDrivers(): void {
    for (const [driver, state] of Array.from(this.drivers)) {
      if (this.host.isOwnedDriver(driver)) continue
      state.attemptGen++
      this.drivers.delete(driver)
    }
  }

  private reconcileTimer(): void {
    if (this.disposed || this.host.isParked()) {
      this.cancelArmedTimer()
      return
    }
    if (!this.host.canSync()) {
      this.pruneUnownedDrivers()
      this.cancelArmedTimer()
      return
    }
    const now = this.clock.now()
    const earliest = this.earliestDueAt(now)
    if (earliest === undefined) {
      this.cancelArmedTimer()
      return
    }
    if (this.armedWakeAt !== undefined) {
      if (this.armedWakeAt <= earliest || this.armedWakeAt <= now) return
      this.cancelArmedTimer()
    }
    this.armWake(now, earliest)
  }

  private earliestDueAt(now: number): number | undefined {
    let earliest: number | undefined
    for (const [driver, state] of Array.from(this.drivers)) {
      if (!this.host.isOwnedDriver(driver)) {
        state.attemptGen++
        this.drivers.delete(driver)
        continue
      }
      if (driver.isHolding) continue
      const due = this.driverDueAt(driver, state, now)
      if (due === undefined) continue
      earliest = earliest === undefined ? due : Math.min(earliest, due)
    }
    return earliest
  }

  private driverDueAt(driver: D, state: DriverSyncState, now: number): number | undefined {
    if (state.firstDirtyAt !== undefined && state.lastDirtyAt !== undefined) {
      const target = this.targetWakeAt(state.firstDirtyAt, state.lastDirtyAt)
      if (state.inFlightAuto && target <= now) return undefined
      return target
    }
    if (state.inFlightAuto || state.retryAt === undefined) return undefined
    if (!driver.awaitsRetry) {
      state.retryAt = undefined
      this.pruneIfIdle(driver, state)
      return undefined
    }
    return state.retryAt
  }

  private armWake(now: number, target: number): void {
    const delayMs = Math.max(0, target - now)
    const gen = ++this.timerGen
    this.armedWakeAt = now + delayMs
    this.cancelTimer = this.clock.after(delayMs, () => this.onWake(gen))
  }

  private onWake(gen: number): void {
    if (gen !== this.timerGen) return
    this.clearArmedTimerFields()
    if (this.disposed || this.host.isParked()) return
    if (!this.host.canSync()) {
      this.pruneUnownedDrivers()
      return
    }
    const now = this.clock.now()
    const dueNormal: Array<[D, DriverSyncState]> = []
    const dueRetry: Array<[D, DriverSyncState]> = []
    for (const [driver, state] of Array.from(this.drivers)) {
      this.classifyDueDriver(driver, state, now, dueNormal, dueRetry)
    }
    for (const [driver, state] of dueNormal) this.startNormalSync(driver, state)
    for (const [driver, state] of dueRetry) this.startRetrySync(driver, state)
    this.reconcileTimer()
  }

  private classifyDueDriver(
    driver: D,
    state: DriverSyncState,
    now: number,
    dueNormal: Array<[D, DriverSyncState]>,
    dueRetry: Array<[D, DriverSyncState]>,
  ): void {
    if (!this.host.isOwnedDriver(driver)) {
      state.attemptGen++
      this.drivers.delete(driver)
      return
    }
    if (state.inFlightAuto || driver.isHolding) return
    if (state.firstDirtyAt !== undefined && state.lastDirtyAt !== undefined) {
      if (this.targetWakeAt(state.firstDirtyAt, state.lastDirtyAt) > now) return
      state.firstDirtyAt = undefined
      state.lastDirtyAt = undefined
      state.retryAt = undefined
      dueNormal.push([driver, state])
      return
    }
    if (state.retryAt === undefined || state.retryAt > now) return
    state.retryAt = undefined
    if (driver.awaitsRetry) {
      dueRetry.push([driver, state])
      return
    }
    this.pruneIfIdle(driver, state)
  }

  private startNormalSync(driver: D, state: DriverSyncState): void {
    this.runDriverSync(driver, state, AutoSyncKind.NORMAL)
  }

  private startRetrySync(driver: D, state: DriverSyncState): void {
    if (this.shuttingDown) this.lastRetries.add(driver)
    this.runDriverSync(driver, state, AutoSyncKind.RETRY)
  }

  private runDriverSync(driver: D, state: DriverSyncState, kind: AutoSyncKind): void {
    state.inFlightAuto = true
    const attempt = ++state.attemptGen
    void this.host.syncDriver(driver).then(
      (result) => this.onAutoSyncFinished(driver, state, attempt, true, kind, result === undefined),
      () => this.onAutoSyncFinished(driver, state, attempt, false, kind, false),
    )
  }

  private startPressureSync(
    driver: D,
    state: DriverSyncState,
    targetEpoch: Promise<CommitReceipt>,
  ): void {
    state.inFlightAuto = true
    const attempt = ++state.attemptGen
    void this.host.syncPressureEpoch(driver, targetEpoch).then(
      (receipt) =>
        this.onAutoSyncFinished(
          driver,
          state,
          attempt,
          true,
          AutoSyncKind.PRESSURE,
          receipt === undefined,
        ),
      () => this.onAutoSyncFinished(driver, state, attempt, false, AutoSyncKind.PRESSURE, false),
    )
  }

  private onAutoSyncFinished(
    driver: D,
    state: DriverSyncState,
    attempt: number,
    succeeded: boolean,
    kind: AutoSyncKind,
    skipped: boolean,
  ): void {
    if (attempt !== state.attemptGen) return
    state.inFlightAuto = false
    if (
      this.disposed ||
      !this.host.canSync() ||
      this.host.isParked() ||
      !this.host.isOwnedDriver(driver) ||
      driver.isHolding
    ) {
      if (!driver.isHolding) this.drivers.delete(driver)
      this.reconcileTimer()
      return
    }
    if (!succeeded || driver.awaitsRetry) {
      this.handleFailedAutoSync(driver, state, kind, skipped)
      return
    }
    this.handleSucceededAutoSync(driver, state, skipped)
  }

  private handleFailedAutoSync(
    driver: D,
    state: DriverSyncState,
    kind: AutoSyncKind,
    skipped: boolean,
  ): void {
    state.pendingPressureEpoch = undefined
    if (driver.awaitsRetry) {
      state.retryDelayMs = this.nextRetryDelayMs(state, kind, skipped)
      if (state.firstDirtyAt === undefined) this.scheduleRetry(driver, state, this.clock.now())
    }
    this.dispatchDueOrReconcile(driver, state)
  }

  private nextRetryDelayMs(state: DriverSyncState, kind: AutoSyncKind, skipped: boolean): number {
    if (skipped) return state.retryDelayMs
    if (kind === AutoSyncKind.RETRY) {
      return Math.min(COMMIT_RETRY_BACKOFF_FACTOR * state.retryDelayMs, MAX_COMMIT_RETRY_MS)
    }
    return FIRST_COMMIT_RETRY_MS
  }

  private handleSucceededAutoSync(driver: D, state: DriverSyncState, skipped: boolean): void {
    state.retryDelayMs = FIRST_COMMIT_RETRY_MS
    state.retryAt = undefined
    const successor = state.pendingPressureEpoch
    state.pendingPressureEpoch = undefined
    if (successor !== undefined && driver.isWorkingEpoch(successor)) {
      state.firstDirtyAt = undefined
      state.lastDirtyAt = undefined
      this.reconcileTimer()
      this.startPressureSync(driver, state, successor)
      return
    }
    if (skipped && driver.hasPendingWrites && state.firstDirtyAt === undefined) {
      const now = this.clock.now()
      state.firstDirtyAt = now
      state.lastDirtyAt = now
    }
    this.dispatchDueOrReconcile(driver, state)
  }

  private dispatchDueOrReconcile(driver: D, state: DriverSyncState): void {
    if (
      state.firstDirtyAt !== undefined &&
      state.lastDirtyAt !== undefined &&
      this.targetWakeAt(state.firstDirtyAt, state.lastDirtyAt) <= this.clock.now()
    ) {
      state.firstDirtyAt = undefined
      state.lastDirtyAt = undefined
      state.retryAt = undefined
      this.reconcileTimer()
      this.startNormalSync(driver, state)
      return
    }
    this.pruneIfIdle(driver, state)
    this.reconcileTimer()
  }

  private clearArmedTimerFields(): void {
    this.cancelTimer = undefined
    this.armedWakeAt = undefined
  }

  private cancelArmedTimer(): void {
    const cancel = this.cancelTimer
    this.timerGen++
    this.clearArmedTimerFields()
    cancel?.()
  }
}
