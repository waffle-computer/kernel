import { expect } from "bun:test"
import { Kernel } from "./core.ts"

class Ended extends Error {}
/** The kernel of a Worker that can be ended right after what it did begins to count. */
export class EndingKernel extends Kernel {
  private atEnd: Int32Array | undefined
  private ends = false
  override savepoint(): void {
    super.savepoint()
    if (!this.ends) return
    this.ends = false
    this.atEnd = this.words.slice()
    throw new Ended()
  }
  /** Ends it in the middle of `act`. It would tidy up after an error, so all is put back to how it was then. */
  endIn(act: () => void): void {
    this.ends = true
    expect(act).toThrow(Ended)
    this.words.set(this.atEnd!)
  }
}
