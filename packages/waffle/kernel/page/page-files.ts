/** The files as a page uses them. Whoever has a page wait for them does it here, and so no longer than the end of its runtime allows. */
import { BLOCK } from "../abi/calls.ts"
import {
  Files,
  type FilesInRust,
  type KernelLayout,
  PAGE_OWNER,
  type PageFilesInRust,
} from "../core.ts"
import type { LastCalls } from "./own/last-calls.ts"

export class PageFiles extends Files {
  constructor(
    memory: SharedArrayBuffer,
    at: KernelLayout,
    readonly lastCalls: LastCalls,
    /** The same calls in Rust, as far as they are there and the system has that core. */
    readonly inRust?: PageFilesInRust | undefined,
  ) {
    super(memory, at, PAGE_OWNER + 1)
    // A page may not sleep.
    this.lock.mayPark = false
  }
  override patient(work: () => number): Promise<number> {
    const step = this.lastCalls.step(this.w, work)
    const { inRust } = this
    return super.patient(inRust ? this.stepOf(inRust, step) : step)
  }
  /** One that Rust keeps is a file of the page's own process, so Rust has to close it. */
  override hold(ino: number, source: Int32Array): number {
    return this.inRust?.hold(ino, source) ?? super.hold(ino, source)
  }
  override close(handle: number): number {
    return this.inRust?.close(handle) ?? super.close(handle)
  }
  /** The calls in Rust that a step makes hear when it is over, and `patient` when one of them has asked the disk for something new. */
  private stepOf(rust: FilesInRust, step: () => number): () => number {
    let asked = 0
    return () => {
      const result = step()
      if (result !== BLOCK) rust.over()
      else if (rust.asked !== asked) this.asked++
      asked = rust.asked
      return result
    }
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
