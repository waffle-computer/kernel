/** The end of a runtime: what has to be closed, in which order, and what went wrong on the way. */
import { textOf } from "../../lane/adapters.ts"

type Close = () => void | Promise<void>

/** Lists steps, and runs them once, the youngest first. */
class Steps {
  private readonly all: { readonly close: Close }[] = []

  /** Answers how to take it back. */
  add(close: Close): () => void {
    const entry = { close }
    this.all.push(entry)
    return () => {
      const at = this.all.indexOf(entry)
      if (at >= 0) this.all.splice(at, 1)
    }
  }
  /** Also those that come while it runs. */
  async run(attempt: (close: Close) => Promise<void>): Promise<void> {
    for (let entry = this.all.pop(); entry; entry = this.all.pop()) await attempt(entry.close)
  }
}

/** What only the kernel itself does. */
export interface LastSteps {
  /** End all programs. */
  readonly kill: Close
  /** Save the files, close their volume and end all Workers. */
  readonly save: Close
  /** Another runtime may have the page. */
  readonly leave: Close
}
const OVER = "Runtime is disposed"

export class Ending {
  private readonly stopping = new AbortController()
  private readonly groups = new Steps()
  private readonly hooks = new Steps()
  private ended: Promise<void> | undefined
  private isSaving = false
  /** Why the runtime has ended by itself. Then its files can't be used any more, and every later call says this. */
  failure: Error | undefined

  /** Aborted as soon as the end begins. */
  get signal(): AbortSignal {
    return this.stopping.signal
  }
  get hasBegun(): boolean {
    return this.stopping.signal.aborted
  }
  /** For a call that starts something new. */
  mustGoOn(): void {
    if (this.hasBegun) throw this.reason
  }
  /** What a call says that comes too late. */
  get reason(): Error {
    return this.failure ?? new Error(OVER)
  }
  /** The same for a call about files. Whoever cleans up after the programs may still use them. */
  mustHaveFiles(): void {
    if (this.failure || this.isSaving) throw this.reason
  }
  /** A group closes something of its own then. The programs are over by that time, and files can still be used. */
  onClose(close: Close): () => void {
    return this.groups.add(close)
  }
  /** The same for `runtime.onDispose`, after all groups. */
  onDispose(hook: Close): () => void {
    this.mustGoOn()
    return this.hooks.add(hook)
  }
  /** Every step is done, whatever went wrong in one before it. All calls get the same promise. */
  end(last: LastSteps): Promise<void> {
    return (this.ended ??= this.run(last))
  }
  private async run({ kill, save, leave }: LastSteps): Promise<void> {
    const errors: unknown[] = []
    const attempt = async (step: Close): Promise<void> => {
      try {
        await step()
      } catch (error) {
        errors.push(error)
      }
    }
    this.stopping.abort(this.reason)
    await attempt(kill)
    await this.groups.run(attempt)
    await this.hooks.run(attempt)
    this.isSaving = true
    await attempt(save)
    await attempt(leave)
    // Whatever else went wrong follows from that. Nobody can say either whether something was unsaved.
    if (this.failure) throw this.failure
    if (errors.length === 1) throw errors[0]
    // Most callers only show this text, and one of the reasons can be that changes are lost.
    if (errors.length > 1)
      throw new AggregateError(errors, `Runtime disposal failed: ${errors.map(textOf).join("; ")}`)
  }
}
