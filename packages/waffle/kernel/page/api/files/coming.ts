/** The code of the page's calls about files, for calls that may come before it is there. */
import { memoizeLoad } from "../../../../core/control/memoize-load.ts"
import { unlessAborted } from "../../own/aborts.ts"
import { canceled } from "../../own/last-calls.ts"
import type { FileCalls } from "./calls.ts"

export class ComingCalls {
  /** Aborted when no call gets files any more. */
  private readonly over = new AbortController()
  private readonly waiting = new Set<Promise<FileCalls>>()
  /** All calls wait for the same promise, so none overtakes one before it. */
  private readonly calls: () => Promise<FileCalls>

  constructor(load: () => Promise<FileCalls>) {
    this.calls = memoizeLoad(() => unlessAborted(load(), this.over.signal))
  }
  /** For one call. */
  get(): Promise<FileCalls> {
    const calls = this.calls()
    const call = calls.then((all) => all)
    const forget = (): void => void this.waiting.delete(call)
    this.waiting.add(call)
    call.then(forget, forget)
    return call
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
