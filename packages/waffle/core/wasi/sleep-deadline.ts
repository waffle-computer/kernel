import { NumberConstructor } from "../../proc/intrinsics/core.js"
import type { SleepHooks, SleepWait } from "../control/sleep.js"
import { CLOCK_MONOTONIC, nowNs, type SupportedClock } from "./constants.js"

const NS_PER_MS = 1_000_000n
const NS_PER_MS_NUMBER = NumberConstructor(NS_PER_MS)

/** Leave the wait through its cleanup, without committing an I/O result or dispatching a handler. */
export class SleepWithdrawal {
  constructor(
    readonly wait: SleepWait,
    readonly token: number,
  ) {}
}

/** One eligible wait. Unrelated wakes keep its original idle deadline. */
export class SleepDeadline {
  private deadlineMs: number | undefined

  constructor(
    private readonly hooks: SleepHooks,
    private readonly wait: SleepWait,
    private readonly eligible: () => boolean,
    private readonly clock: (clock: SupportedClock) => bigint = nowNs,
  ) {}

  arm(): void {
    if (this.deadlineMs !== undefined || !this.eligible()) return
    const since = this.clock(CLOCK_MONOTONIC)
    this.deadlineMs = NumberConstructor(since) / NS_PER_MS_NUMBER + this.hooks.idleSleepTimeoutMs
    this.hooks.control.advertise(since / NS_PER_MS)
    this.hooks.advertise()
  }

  disarm(): void {
    if (this.deadlineMs === undefined) return
    this.deadlineMs = undefined
    this.hooks.control.disarm()
  }

  /** Called after sampling the park word and checking for a real result and signals. */
  beforePark(timeoutMs: number, withdraw?: () => boolean): number {
    if (this.deadlineMs === undefined) return timeoutMs
    if (!this.eligible()) {
      this.disarm()
      return timeoutMs
    }
    const remaining =
      this.deadlineMs - NumberConstructor(this.clock(CLOCK_MONOTONIC)) / NS_PER_MS_NUMBER
    const token = this.hooks.control.requested()
    if (!token && remaining > 0) return Math.min(timeoutMs, remaining)
    // CLAIMED can precede PARKED as well as DONE. Both transitions wake the sampled
    // park word. Never spin on an expired deadline while the owner holds the request.
    if (withdraw && !withdraw()) return timeoutMs
    this.disarm()
    this.hooks.control.clear(token)
    throw new SleepWithdrawal(this.wait, token)
  }
}
