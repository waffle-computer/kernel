// Kills pool Workers at random moments while programs run, and puts new ones in their place.
import type { Kernel } from "../kernel/kernel.ts"
import { MAX_WORKERS } from "../kernel/layout.ts"

export interface Target {
  terminate(): void
  /** Resolves once the Worker is really gone. */
  gone(): Promise<void>
}
export interface KillPlan {
  readonly kernel: Kernel
  readonly live: Map<number, Target>
  readonly start: (worker: number) => Promise<Target>
  /** Share of kills that first mark the Worker as condemned under the lock. */
  readonly condemn: number
  readonly restMs: number
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export class Killer {
  readonly counts = { kills: 0, condemned: 0, heldTheLock: 0, halfDone: 0, lockReleased: 0 }
  readonly replacedMs: number[] = []
  readonly goneMs: number[] = []
  private running = true
  private readonly free: number[]
  private readonly pending = new Set<Promise<void>>()
  private readonly loop: Promise<void>

  constructor(private readonly plan: KillPlan) {
    this.free = Array.from({ length: MAX_WORKERS - 1 }, (_, i) => i + 1).filter((number) => !plan.live.has(number))
    this.loop = this.run()
  }

  /** Stops killing and waits until every dead Worker has been cleaned up after. */
  async stop(): Promise<void> {
    this.running = false
    await this.loop
    await Promise.all(this.pending)
  }

  private async run(): Promise<void> {
    const { live, restMs } = this.plan
    while (this.running) {
      await sleep(Math.random() * restMs)
      const numbers = Array.from(live.keys())
      const number = numbers[Math.floor(Math.random() * numbers.length)]
      if (number === undefined || this.free.length === 0) continue
      const target = live.get(number)!
      live.delete(number)
      this.counts.kills++
      const done = Math.random() < this.plan.condemn ? this.condemn(number, target) : this.terminate(number, target)
      this.pending.add(done)
      void done.finally(() => this.pending.delete(done))
    }
  }

  private async replace(from: number): Promise<void> {
    const number = this.free.shift()!
    this.plan.live.set(number, await this.plan.start(number))
    this.replacedMs.push(performance.now() - from)
  }

  /** Nobody has to wait for the proof that the Worker is gone, except its number and its blocks. */
  private async condemn(number: number, target: Target): Promise<void> {
    const from = performance.now()
    this.counts.condemned++
    await this.plan.kernel.condemnAsync(number)
    target.terminate()
    let gone = false
    const proof = target.gone().then(() => (gone = true))
    const replaced = this.replace(from)
    while (!gone) {
      if (this.plan.kernel.releaseFor(number)) this.counts.lockReleased++
      await Promise.race([sleep(1), proof])
    }
    await this.cleanUp(number, from)
    await replaced
  }

  /** Without the mark, whoever needs the lock may have to wait until the Worker is gone. */
  private async terminate(number: number, target: Target): Promise<void> {
    const from = performance.now()
    target.terminate()
    await target.gone()
    await this.cleanUp(number, from)
    await this.replace(from)
  }

  private async cleanUp(number: number, from: number): Promise<void> {
    this.goneMs.push(performance.now() - from)
    const { heldLock, undone } = await this.plan.kernel.recover(number)
    if (heldLock) this.counts.heldTheLock++
    if (undone > 0) this.counts.halfDone++
    await this.plan.kernel.revive(number)
    this.free.push(number)
  }
}
