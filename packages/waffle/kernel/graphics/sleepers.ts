/** Wakes the processes of a Worker that wait for a word outside the kernel's tables. */
import type { WorkerKernel as Kernel } from "../worker/task/binding.ts"

/** What `Atomics.waitAsync` answers: a value at once, or a promise of one. */
interface Waiting {
  readonly value: unknown
}

/** WebKit loses some wake-ups, so a Worker also looks by itself, less and less often. */
const FIRST_LOOK_MS = 16
const LAST_LOOK_MS = 250
const LOOK_GROWTH = 4

export class Sleepers {
  private readonly slots = new Set<number>()
  /** One wait serves everybody, and goes on when nobody needs it any more. */
  private isListening = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private lookMs = FIRST_LOOK_MS

  constructor(
    private readonly kernel: Kernel,
    private readonly listen: (seen: number) => Waiting,
  ) {}

  /** `seen` is what the word was before the caller found nothing. */
  add(slot: number, seen: number): void {
    this.slots.add(slot)
    this.timer ??= setTimeout(() => this.look(), this.lookMs)
    if (this.isListening) return
    const waiting = this.listen(seen)
    this.isListening = true
    // A word that has changed already is as good as one that will. The process has to be asleep before it is woken.
    void Promise.resolve(waiting.value).then(() => this.heard())
  }
  private heard(): void {
    this.isListening = false
    this.lookMs = FIRST_LOOK_MS
    this.wake()
  }
  private look(): void {
    this.lookMs = Math.min(LAST_LOOK_MS, this.lookMs * LOOK_GROWTH)
    this.wake()
  }
  private wake(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    const woken = Array.from(this.slots)
    this.slots.clear()
    for (const slot of woken) this.kernel.wakeProcess(slot)
  }
}
