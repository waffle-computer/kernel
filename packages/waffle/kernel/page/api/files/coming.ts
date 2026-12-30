/** The code of the page's calls about files, for calls that may come before it is there. */
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { canceled } from "../../own/last-calls.ts"
import type { FileCalls } from "./calls.ts"

export class ComingCalls {
  private readonly over = new AbortController()
  /** Aborted when no call gets files any more. That is after the end of the runtime has begun, because the last writes still need them. */
  readonly signal = this.over.signal
  private readonly waiting = new Set<Promise<unknown>>()
  /** All calls wait for the same promise, so none overtakes one before it. */
  private readonly load: () => Promise<void>
  private calls: FileCalls | undefined

  constructor(load: () => Promise<FileCalls>) {
    this.load = memoizeLoad(async () => {
      this.calls = await unlessAborted(load(), this.signal)
    })
  }
  /** `work` begins at once when the code is there, and after the calls that have waited for it. */
  async run<T>(work: (calls: FileCalls) => T): Promise<Awaited<T>> {
    if (this.calls && this.waiting.size === 0) return await work(this.calls)
    // Not what the call answers but that it has begun, because others wait for that.
    const begun = this.load().then(() => ({ answer: work(this.calls!) }))
    const forget = (): void => void this.waiting.delete(begun)
    this.waiting.add(begun)
    begun.then(forget, forget)
    const { answer } = await begun
    return await answer
  }
  /** Settles when the calls so far are done with the files, or have failed. At once when there are none. */
  async done(): Promise<void> {
    if (this.waiting.size > 0) await Promise.allSettled(this.waiting)
    await this.calls?.done()
  }
  /**
   * What the page wrote just before the end is still saved: calls that wait for their code get it, and have begun when this
   * settles. After `limitMs` those that still wait fail.
   */
  async end(limitMs: number): Promise<void> {
    const timer = setTimeout(() => this.over.abort(canceled()), limitMs)
    while (this.waiting.size > 0) await Promise.allSettled(this.waiting)
    clearTimeout(timer)
    this.over.abort(canceled())
  }
}
