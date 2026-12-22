import { cancelInterval, scheduleInterval } from "../../proc/intrinsics/host.js"

/** Longest a lane waits before the kernel looks at it again, should its wake be lost. */
const DOORBELL_RECHECK_MS = 250

/** Calls `recheck` repeatedly until the function it returns is called. */
export type RecheckTimer = (recheck: () => void) => () => void

const recheckInterval: RecheckTimer = (recheck) => {
  const interval = scheduleInterval(recheck, DOORBELL_RECHECK_MS)
  return () => cancelInterval(interval)
}

/**
 * The kernel's one timer for lost doorbell wakes. WebKit can lose the Worker wake for a settled
 * `Atomics.waitAsync`, and then the promise never runs. A timeout on each wait would recover it
 * too, but costs WebKit two timers for every request. This timer covers all lanes and runs only
 * between `start` and `stop`.
 */
export class DoorbellRecheck {
  private cancel: (() => void) | undefined

  constructor(
    private readonly recheck: () => void,
    /** `null` disables the recheck for tests. */
    private readonly timer: RecheckTimer | null = recheckInterval,
  ) {}

  start(): void {
    this.cancel ??= this.timer?.(this.recheck)
  }

  stop(): void {
    this.cancel?.()
    this.cancel = undefined
  }
}
