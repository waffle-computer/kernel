/** Steps on the files that a start needs. They end with it: whoever goes on to ask for the lock then would do it for nobody. */
import type { PageFiles } from "../../page-files.ts"
import { Steps } from "../files/steps.ts"

export class StartSteps extends Steps {
  constructor(
    files: PageFiles,
    /** Aborted when nobody waits for the start any more. It never is once the start is over, so later steps can be made too. */
    private readonly signal: AbortSignal,
  ) {
    super(files)
  }
  /** All other steps are made of this one. */
  override attempt(work: () => number, user?: number): Promise<number> {
    const { signal } = this
    const unlessOver = (): number => {
      signal.throwIfAborted()
      return work()
    }
    return super.attempt(unlessOver, user)
  }
}
