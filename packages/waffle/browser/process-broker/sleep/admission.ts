import type { SleepControl } from "../../../core/control/sleep.js"
import { untilAborted } from "../../../core/control/until-aborted.js"
import { CONTROL_GRANT_BYTES, CONTROL_GRANT_STATE_BYTES } from "../../../memory/control.js"
import type { ProcessPlan, RuntimeReservations } from "../../../memory/reservations.js"
import { runtimeBudgetBytes, watchReleasedCapacity } from "../../../memory/runtime-budget.js"
import {
  SharedMemoryAdmissionError,
  SharedMemoryRefusalKind,
} from "../../../memory/shared-memory-refusal.js"
import type { WorkerProcessTransport } from "../../../proc/worker-client.js"
import { DEFAULT_BOUNDED_ADMITTED_LANES } from "../../../vfs/transport/lane-layout.js"
import { noRoom } from "../threads/memory-room.js"
import { HOST_CLOCK, type ThreadImageClock } from "../threads/clock.js"
import { AdmissionPressure } from "./admission-pressure.js"
import {
  imageShapes,
  PendingLaunch,
  type AdmittedLaunchReservation,
  type MainImageRequest,
} from "./admission-reservation.js"

export type { AdmittedLaunchReservation, MainImageRequest }

const RETRY_DELAYS_MS = [50, 100, 200, 400, 1_000] as const
const FIRST_WAIT_TIMEOUT_MS = 15_000
const COMMAND_IMAGES = 6
const COMMAND_LANES = 32
const DESKTOP_TARGET = 64

function awakeTarget(reservations: RuntimeReservations): number {
  const budget = runtimeBudgetBytes(reservations)
  if (budget === null) return DESKTOP_TARGET
  const images = Math.floor(budget / (CONTROL_GRANT_BYTES + CONTROL_GRANT_STATE_BYTES))
  return Math.max(
    1,
    Math.min(images - COMMAND_IMAGES, DEFAULT_BOUNDED_ADMITTED_LANES - COMMAND_LANES),
  )
}

function victimCount(error: unknown): number {
  if (!(error instanceof SharedMemoryAdmissionError)) return 1
  const { refusal } = error
  if (refusal.kind !== SharedMemoryRefusalKind.BUDGET) return 1
  return Math.max(1, Math.ceil((refusal.requested - refusal.available) / CONTROL_GRANT_BYTES))
}

/** Stops idle Workers that a refused image may need. Undefined when none can help. */
export type IdleRoom = (error: unknown) => Promise<void> | undefined

interface GateOptions {
  readonly idleRoom?: IdleRoom
  readonly clock?: ThreadImageClock
  readonly softAwakeShellTarget?: number
}

/** Page admission owns pressure and reservations. Only the image owner can prove teardown. */
export class MainImageAdmissionGate {
  private readonly clock: ThreadImageClock
  private readonly target: number
  private readonly idleRoom?: IdleRoom
  private readonly pressure: AdmissionPressure
  private readonly pending = new Map<WorkerProcessTransport, PendingLaunch>()
  private readonly firstWait = new Set<() => void>()
  private readonly retries = new Set<() => void>()
  private readonly unsubscribe?: () => void
  private askingIdle = false
  private closed = false
  private epoch = 0

  constructor(
    private readonly reservations: RuntimeReservations,
    options: GateOptions = {},
  ) {
    this.clock = options.clock ?? HOST_CLOCK
    this.idleRoom = options.idleRoom
    this.pressure = new AdmissionPressure(this.clock)
    this.target = options.softAwakeShellTarget ?? awakeTarget(reservations)
    this.unsubscribe = watchReleasedCapacity(reservations, () => this.externalRelease())
  }

  get active(): boolean {
    return this.pressure.count > 0 || this.pending.size > 0 || this.retries.size > 0
  }

  get externalCapacityEpoch(): number {
    return this.epoch
  }

  track(control: SleepControl, wakePark: () => void): void {
    this.ensureOpen()
    this.pressure.track(control, wakePark)
  }

  eligible(control: SleepControl): void {
    if (this.pressure.eligible(control)) this.signalFirstWait()
  }

  refused(control: SleepControl, token: number): void {
    this.pressure.refused(control, token)
  }

  /** Unregister only after all teardown fences. Failed hidden wakes retire without progress. */
  untrack(control: SleepControl): void {
    if (this.pressure.untrack(control)) this.signalFirstWait()
  }

  externalRelease(): void {
    if (this.closed) return
    this.epoch++
    this.signalFirstWait()
    for (const retry of this.retries) retry()
  }

  private signalFirstWait(): void {
    for (const resume of this.firstWait) resume()
  }

  private ensureOpen(signal?: AbortSignal): void {
    signal?.throwIfAborted()
    if (this.closed) throw new Error("Process admission is closed")
  }

  /** Registration and the epoch comparison happen in one turn. No timer survives a wake. */
  async waitForRetry(
    startExternalEpoch: number,
    failureCount: number,
    signal: AbortSignal,
  ): Promise<void> {
    this.ensureOpen(signal)
    if (startExternalEpoch !== this.epoch) return
    // The engine can fail while copying a snapshot or instantiating even when the ledger fits.
    // An actual teardown interrupts backoff. Refusal and merely consuming a token do not.
    void this.pressure.evict(1)
    if (startExternalEpoch !== this.epoch) return
    const delay = RETRY_DELAYS_MS[Math.min(failureCount, RETRY_DELAYS_MS.length - 1)]!
    await this.wait(this.retries, delay, signal)
    this.ensureOpen(signal)
  }

  private wait(waiters: Set<() => void>, delay: number, signal?: AbortSignal): Promise<boolean> {
    const waiting = Promise.withResolvers<boolean>()
    const finish = (progress: boolean) => {
      cancel()
      signal?.removeEventListener("abort", resume)
      waiters.delete(resume)
      waiting.resolve(progress)
    }
    const resume = () => finish(true)
    const cancel = this.clock.after(delay, () => finish(false))
    waiters.add(resume)
    signal?.addEventListener("abort", resume, { once: true })
    return waiting.promise
  }

  async admitBeforeAttach(
    transport: WorkerProcessTransport,
    plan: ProcessPlan,
    request: MainImageRequest,
  ): Promise<AdmittedLaunchReservation> {
    this.ensureOpen(request.signal)
    const shapes = imageShapes(request)
    const excess = this.pressure.count - this.target + 1
    // The target only asks sleepers early. Nothing waits for them while the ledger has room.
    if (excess > 0) void this.pressure.evict(excess)
    const deadline = this.clock.now() + FIRST_WAIT_TIMEOUT_MS
    const finish = () => {
      this.pending.delete(transport)
      if (!request.wake) this.signalFirstWait()
    }
    for (;;) {
      this.ensureOpen(request.signal)
      if (this.pending.has(transport)) throw new Error("Transport already has a reserved launch")
      try {
        const held = new PendingLaunch(this.reservations, request, plan, shapes, finish)
        this.pending.set(transport, held)
        return held
      } catch (error) {
        if (!noRoom(error) || this.clock.now() >= deadline) throw error
        await this.makeRoom(error, deadline, request.signal)
      }
    }
  }

  /**
   * Asks the idle Workers that a failed wake may need to leave. The wake tries again after a delay
   * and does not wait for them, because a stopped Worker may never leave. While one request is
   * open, no other starts. The pools report a stop that fails.
   */
  askIdle(error: unknown): void {
    if (this.closed || this.askingIdle) return
    const idle = this.idleRoom?.(error)
    if (!idle) return
    this.askingIdle = true
    const settled = () => {
      this.askingIdle = false
    }
    void idle.then(settled, settled)
  }

  private hasBootingImage(): boolean {
    if (this.pressure.booting) return true
    for (const held of this.pending.values()) if (held.booting) return true
    return false
  }

  private async makeRoom(error: unknown, deadline: number, signal?: AbortSignal): Promise<void> {
    const idle = this.idleRoom?.(error)
    // A stopped Worker may never leave, and the process can end meanwhile.
    if (idle) return signal ? untilAborted(idle, signal) : idle
    const wave = this.pressure.evict(victimCount(error), signal)
    if (wave) return wave
    if (
      !(error instanceof SharedMemoryAdmissionError) ||
      error.refusal.kind !== SharedMemoryRefusalKind.BUDGET
    )
      throw error
    if (!this.hasBootingImage()) throw error
    if (!(await this.wait(this.firstWait, deadline - this.clock.now(), signal))) throw error
  }

  forLaunch(transport: WorkerProcessTransport): PendingLaunch | undefined {
    return this.pending.get(transport)
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.unsubscribe?.()
    this.pressure.dispose()
    for (const held of this.pending.values()) held.release()
    this.signalFirstWait()
    for (const retry of this.retries) retry()
  }
}
