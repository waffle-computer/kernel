import { Files } from "../../kernel/core.ts"

/** Interrupt a multi-step change only after the store has released the lock. */
export class SteppedFiles extends Files {
  afterStep?: () => void

  override pauseStep(): number {
    const result = super.pauseStep()
    this.afterStep?.()
    return result
  }
}
