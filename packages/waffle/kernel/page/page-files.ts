/** The files as a page uses them. Whoever has a page wait for them does it here, and so no longer than the end of its runtime allows. */
import { Files, type FilesInRust, type KernelLayout, PAGE_OWNER } from "../core.ts"
import type { LastCalls } from "./own/last-calls.ts"

export class PageFiles extends Files {
  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    readonly lastCalls: LastCalls,
    /** The same calls in Rust as root, as far as they are there and the system has that core. */
    readonly inRust: () => FilesInRust | undefined = () => undefined,
  ) {
    super(memory, at, PAGE_OWNER + 1)
    // A page may not sleep.
    this.lock.mayPark = false
  }
  override patient(work: () => number): Promise<number> {
    return super.patient(this.lastCalls.step(this.w, work))
  }
  /** What was deleted is freed after the call, which knows its answer by then. So what is left at the end is no error. */
  override async reapLater(): Promise<void> {
    const isTooLate = this.lastCalls.waiting(this.w)
    // One step of it. No change is open, so this ends none.
    const free = (): number => this.end()
    let last: number | undefined = 0
    while (this.mayReap && last !== undefined)
      last = await this.lock.whenTaken(free, undefined, () => isTooLate(false))
  }
}
