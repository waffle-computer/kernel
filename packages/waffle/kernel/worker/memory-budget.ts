/**
 * What all programs of a page may have together. Without a limit, one program can use up the tab, and everybody ends with
 * it. Each Worker counts its own in the tables, so the count is right when a Worker lives longer than its programs, and
 * also when it is ended. A dropped instance counts no more, though the browser frees its memory only when it collects.
 */
import { type Kernel } from "../core.ts"
import { dropLarge, type Image, sizeOf } from "./program.ts"

/** In pages of 64 KiB. */
export interface MemoryLimits {
  readonly pages: number
  /** What only small programs get, so that a shell and its commands still work when a large one has taken the rest. */
  readonly spare: number
  /** The most that a small program has. */
  readonly small: number
  /**
   * For all memories that threads share, together. An engine may never give one back, so the kernel keeps them for later
   * programs, and what one program made it grow to is gone for programs with a memory of their own.
   */
  readonly shared: number
}
/** 8 GiB, and 256 MiB of it for programs of up to 16 MiB. */
export const MEMORY: MemoryLimits = {
  pages: 1 << 17,
  spare: 1 << 12,
  small: 1 << 8,
  shared: 1 << 16,
}

export class MemoryBudget {
  /** `shared` answers how many pages the memories have that threads share. They belong to no Worker, so none counts them. */
  constructor(
    private readonly kernel: Kernel,
    private readonly shared: () => number,
    private readonly limits: MemoryLimits = MEMORY,
  ) {}

  /** `make` an instance that begins with `pages`. Throws a `RangeError` when there are none left, like an engine. */
  made(pages: number, make: () => Image): Image {
    if (!this.reserve(pages, this.mostFor(pages)))
      throw new RangeError("the programs of this page have no memory left")
    try {
      return make()
    } catch (error) {
      this.kernel.countMemory(-pages)
      throw error
    }
  }
  /**
   * Make a memory at least `missing` pages larger, for its program. It gets half as much again as it has grown since it
   * began, because WebKit copies every memory after the eighth at each step. A program that grows by one step at a time
   * would otherwise wait for the square of its size.
   */
  grow(image: Image, missing: number): boolean {
    const ahead = (sizeOf(image) + missing - image.program.first.pages) >> 1
    return this.add(image, missing + ahead) || this.add(image, missing)
  }
  /** `make` a shared memory larger by `missing` pages, up to `pages`. Throws a `RangeError` when it may not be. */
  share<Made>(missing: number, pages: number, make: () => Made): Made {
    const isIn =
      this.shared() + missing <= this.limits.shared && this.reserve(missing, this.mostFor(pages))
    if (!isIn) throw new RangeError("the programs with threads have no memory left")
    try {
      return make()
    } finally {
      // From here on `shared` has them, or nobody.
      this.kernel.countMemory(-missing)
    }
  }
  /** Make it `pages` large, for a saved program that comes in. That was let in before, so it may have everything. */
  fit(image: Image, pages: number): boolean {
    const missing = pages - sizeOf(image)
    return missing <= 0 || this.add(image, missing, this.limits.pages)
  }
  /** What all programs may have together when one of them gets this large. */
  private mostFor(pages: number): number {
    const { pages: all, spare, small } = this.limits
    return pages > small ? all - spare : all
  }
  private add(image: Image, pages: number, most = this.mostFor(sizeOf(image) + pages)): boolean {
    if (!this.reserve(pages, most)) return false
    try {
      image.memory.grow(pages)
      return true
    } catch {
      this.kernel.countMemory(-pages)
      return false
    }
  }
  /** Whether a program of this size can be saved when it forks. */
  hasRoom(pages: number): boolean {
    const has = (): boolean =>
      this.kernel.memoryHeld() + this.shared() + pages <= this.mostFor(pages)
    return has() || (dropLarge() && has())
  }
  /** What this Worker only keeps for its next fork goes first. */
  private reserve(pages: number, most: number): boolean {
    const own = most - this.shared()
    return (
      this.kernel.reserveMemory(pages, own) ||
      (dropLarge() && this.kernel.reserveMemory(pages, own))
    )
  }
}
