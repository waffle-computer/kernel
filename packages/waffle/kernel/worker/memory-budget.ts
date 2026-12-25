/**
 * What all programs of a page may have together. Without a limit, one program can use up the tab, and everybody ends with
 * it. Each Worker counts its own in the tables, so the count is right when a Worker lives longer than its programs, and
 * also when it is ended. A dropped instance counts no more, though the browser frees its memory only when it collects.
 */
import { type Kernel } from "../core.ts"
import { dropLarge, type Image, PAGE, type Program, sizeOf } from "./program.ts"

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

/** How often somebody asks again for memory after everybody has made room. */
export const ROOM_TRIES = 8

/** Memory that counts although no program has it. */
export interface Held {
  /** It is not needed any more. Only the first call does something. */
  back(): void
}

export class MemoryBudget {
  /**
   * `shared` answers how many pages the memories have that threads share. They belong to no Worker, so none counts them.
   * `makeRoom` gives up what this Worker and the others only keep. With `checked` it throws when a Worker has given back more
   * than it had.
   */
  constructor(
    private readonly kernel: Kernel,
    private readonly shared: () => number,
    private readonly makeRoom: () => void,
    private readonly limits: MemoryLimits = MEMORY,
    private readonly checked = false,
  ) {}

  /** `make` an instance with a memory of its own. Throws a `RangeError` when there is none left, like an engine. */
  made({ first: { pages }, tables }: Program, make: () => Image): Image {
    const made = this.counted(pages + tables, () => {
      const image = make()
      const has = sizeOf(image)
      // What it has is given back when it goes. If that were more than was counted, the others could have too much.
      if (has !== pages)
        throw new WebAssembly.CompileError(`a memory of ${has} pages that says it has ${pages}`)
      return image
    })
    this.countMemories(1)
    return made
  }
  /**
   * An empty memory of one page for some later program, which gets it with `madeIn`. Undefined when all programs of the page
   * have `most` memories or more, or no room.
   */
  empty(maximum: number | undefined, most: number): WebAssembly.Memory | undefined {
    const isRoom =
      this.memories < most && this.kernel.reserveMemory(1, this.mostFor(1) - this.shared())
    if (!isRoom) return undefined
    try {
      const limits = maximum === undefined ? { initial: 1 } : { initial: 1, maximum }
      const memory = new WebAssembly.Memory(limits)
      this.countMemories(1)
      return memory
    } catch {
      this.count(-1)
      return undefined
    }
  }
  /** The same in a `memory` that another program has left. That counts already, and goes when nothing comes of it. */
  madeIn(memory: WebAssembly.Memory, program: Program, make: () => Image): Image {
    const { first, tables } = program
    const has = memory.buffer.byteLength / PAGE
    const missing = Math.max(0, first.pages - has)
    const making = (): Image => {
      memory.grow(missing)
      return make()
    }
    try {
      return this.counted(missing + tables, making, first.pages + tables)
    } catch (error) {
      this.gone(has)
      throw error
    }
  }
  /** The same for one on a shared memory, which has only its tables for itself. */
  madeOnShared({ tables }: Program, make: () => Image): Image {
    return tables === 0 ? make() : this.counted(tables, make)
  }
  /** `make` it with `pages` more. `all` is what it has then. */
  private counted(pages: number, make: () => Image, all = pages): Image {
    if (!this.reserve(pages, this.mostFor(all)))
      throw new RangeError("the programs of this page have no memory left")
    try {
      return make()
    } catch (error) {
      this.count(-pages)
      throw error
    }
  }
  /** A memory is gone, and with it `pages`. */
  gone(pages: number): void {
    this.count(-pages)
    this.countMemories(-1)
  }
  /** Count `bytes` that are needed before a program runs. Undefined when there is no room. */
  hold(bytes: number): Held | undefined {
    // What is smaller than a page doesn't count, so that a script can start when others have taken everything.
    let pages = Math.floor(bytes / PAGE)
    if (pages > 0 && !this.reserveOrMakeRoom(pages)) return undefined
    return {
      back: () => {
        this.count(-pages)
        pages = 0
      },
    }
  }
  /** The programs of this Worker have `pages` more, or fewer. */
  count(pages: number): void {
    const has = this.kernel.countMemory(pages)
    if (this.checked && has < 0) throw new Error(`the programs of a Worker have ${has} pages`)
  }
  /** How many memories all programs of the page have. */
  get memories(): number {
    return this.kernel.memoriesHeld()
  }
  private countMemories(change: number): void {
    const has = this.kernel.countMemories(change)
    if (this.checked && has < 0) throw new Error(`the programs of a Worker have ${has} memories`)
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
      this.count(-missing)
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
      this.count(-pages)
      return false
    }
  }
  /** Whether a program of this size can be saved when it forks. */
  hasRoom(pages: number): boolean {
    const has = (): boolean =>
      this.kernel.memoryHeld() + this.shared() + pages <= this.mostFor(pages)
    return has() || (dropLarge() && has())
  }
  /** Like the start of an instance, which gets a `RangeError` and does the same. */
  private reserveOrMakeRoom(pages: number): boolean {
    const most = this.mostFor(pages)
    if (pages > most) return false
    for (let tries = 0; !this.reserve(pages, most); tries++) {
      if (tries === ROOM_TRIES) return false
      this.makeRoom()
    }
    return true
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
