/** The end of a runtime: what has to be closed, in which order, and what went wrong on the way. */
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

  /** Aborted as soon as the end begins. */
  get signal(): AbortSignal {
    return this.stopping.signal
  }
  get hasBegun(): boolean {
    return this.stopping.signal.aborted
  }
  /** For a call that starts something new. */
  mustGoOn(): void {
    if (this.hasBegun) throw new Error(OVER)
  }
  /** The same for a call about files. Whoever cleans up after the programs may still use them. */
  mustHaveFiles(): void {
    if (this.isSaving) throw new Error(OVER)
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
    this.stopping.abort(new Error(OVER))
    await attempt(kill)
    await this.groups.run(attempt)
    await this.hooks.run(attempt)
    this.isSaving = true
    await attempt(save)
    await attempt(leave)
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, "Runtime disposal failed")
  }
}
