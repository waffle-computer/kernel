/** The files as a page uses them. Whoever has a page wait for them does it here, and so no longer than the end of its runtime allows. */
import { BLOCK } from "../abi/calls.ts"
import {
  type DirSink,
  Files,
  type FilesInRust,
  type KernelLayout,
  PAGE_OWNER,
  type PageFilesInRust,
  type StoreStat,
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
  /** Rust keeps it as a file of the page's own process, and closes it. */
  override hold(ino: number, source: Int32Array): number {
    const { inRust } = this
    return inRust ? inRust.sure(inRust.hold(ino, source)) : super.hold(ino, source)
  }
  override close(handle: number): number {
    return this.inRust?.close(handle) ?? super.close(handle)
  }
  // Whoever has opened a file also looks at it, reads, writes and lists it, and has its position.

  override fstat(handle: number, into: StoreStat): number {
    const seen = this.inRust?.statOpen(handle)
    if (seen === undefined) return super.fstat(handle, into)
    if (typeof seen === "number") return seen
    Object.assign(into, seen)
    return 0
  }

  override readNext(handle: number, into: Uint8Array, shared: boolean): number {
    const inRust = this.byRust(handle, (files) => files.readNext(handle, into))
    return inRust ?? super.readNext(handle, into, shared)
  }
  override read(handle: number, into: Uint8Array, place: number): number {
    const inRust = this.byRust(handle, (files) => files.read(handle, into, place))
    return inRust ?? super.read(handle, into, place)
  }
  override writeNext(handle: number, from: Uint8Array, to?: number): number {
    const inRust = this.byRust(handle, (files) => files.write(handle, from, to))
    return inRust ?? super.writeNext(handle, from, to)
  }
  override truncate(handle: number, bytes: number): number {
    const inRust = this.byRust(handle, (files) => files.truncate(handle, bytes))
    return inRust ?? super.truncate(handle, bytes)
  }
  override seek(handle: number, offset: number, whence: number, shared: boolean): number {
    const inRust = this.byRust(handle, (files) => files.seek(handle, offset, whence))
    return inRust ?? super.seek(handle, offset, whence, shared)
  }
  override readdir(handle: number, after: number, each: DirSink): number {
    const inRust = this.byRust(handle, (files) => files.readdir(handle, after, each))
    return inRust ?? super.readdir(handle, after, each)
  }
  /** `undefined` for a file that TypeScript has opened. */
  private byRust(
    handle: number,
    call: (files: PageFilesInRust) => number | undefined,
  ): number | undefined {
    const { inRust } = this
    return inRust?.descriptorOf(handle) && inRust.sure(call(inRust))
  }
  /** Throws why no file can be used any more, when the kernel's tables are broken. */
  mustBeWhole(): void {
    this.inRust?.mustBeWhole()
  }
  /** The calls in Rust that a step makes hear when it is over, and `patient` when one of them has asked the disk for something new. */
  private stepOf(rust: FilesInRust, step: () => number): () => number {
    let asked = 0
    return () => {
      // Also for a step that only waits, as for the disk Worker, which is ended then.
      rust.mustBeWhole()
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
