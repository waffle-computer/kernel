/**
 * Tells a Worker that takes part in the event loop when others have woken one of its processes, or sent it one.
 * WebKit loses some `Atomics.waitAsync` wake-ups, so it also looks by itself: soon after something happened,
 * and then less and less often.
 */
import type { WorkerKernel } from "./task/binding.ts"

const FIRST_LOOK_MS = 4
const LAST_LOOK_MS = 250
const LOOK_GROWTH = 4

export class WakeListener {
  private seen: number
  private lookMs = FIRST_LOOK_MS
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  /** `onWake` runs at the start of a turn and calls `changed` itself. When it throws, this goes on all the same. */
  constructor(
    private readonly kernel: Pick<WorkerKernel, "words" | "workerWake" | "workerWakeAt">,
    private readonly onWake: () => void,
  ) {
    this.seen = kernel.workerWake
  }
  open(): void {
    this.listen()
    this.lookLater()
  }
  close(): void {
    this.stopped = true
    clearTimeout(this.timer)
    // Until somebody wakes this Worker, its wait would keep the tables and the memories of all its programs.
    Atomics.notify(this.kernel.words, this.kernel.workerWakeAt)
  }
  /** Whether somebody has woken a process here and nobody has looked yet. */
  get called(): boolean {
    return this.kernel.workerWake !== this.seen
  }
  /** Whether the wake word moved since the last time. */
  changed(): boolean {
    const wake = this.kernel.workerWake
    if (wake === this.seen) return false
    this.seen = wake
    return true
  }
  /** Something is likely to happen soon. */
  lookSoon(): void {
    if (this.lookMs === FIRST_LOOK_MS) return
    this.lookMs = FIRST_LOOK_MS
    clearTimeout(this.timer)
    this.timer = undefined
    this.lookLater()
  }
  /** One wait for the wake word is always under way. */
  private listen(): void {
    if (this.stopped) return
    const { words, workerWakeAt } = this.kernel
    const waiting = Atomics.waitAsync(words, workerWakeAt, this.seen)
    const again = (): void => {
      if (this.stopped) return
      try {
        this.onWake()
      } finally {
        this.listen()
      }
    }
    if (waiting.async) void waiting.value.then(again)
    else setTimeout(again, 0)
  }
  private lookLater(): void {
    if (this.timer !== undefined || this.stopped) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.lookMs = Math.min(LAST_LOOK_MS, this.lookMs * LOOK_GROWTH)
      try {
        this.onWake()
      } finally {
        this.lookLater()
      }
    }, this.lookMs)
  }
}
