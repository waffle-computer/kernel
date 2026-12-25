/**
 * What all programs of a page may have together. Without a limit, one program can use up the tab, and everybody ends with
 * it. Each Worker counts its own in the tables, so the count is right when a Worker lives longer than its programs, and
 * also when it is ended. A dropped instance counts no more, though the browser frees its memory only when it collects.
 */
import { type Kernel } from "../core.ts"
import { dropLarge, type Image, PAGE, sizeOf } from "./program.ts"

/** In pages of 64 KiB. */
export interface MemoryLimits {
  readonly pages: number
  /** What only small programs get, so that a shell and its commands still work when a large one has taken the rest. */
  readonly spare: number
  /** The most that a small program has. */
  readonly small: number
}
/** 8 GiB, and 256 MiB of it for programs of up to 16 MiB. */
export const MEMORY: MemoryLimits = { pages: 1 << 17, spare: 1 << 12, small: 1 << 8 }

/** How often somebody asks again for memory after everybody has made room. */
export const ROOM_TRIES = 8

/** Memory that counts although no program has it. */
export interface Held {
  /** It is not needed any more. Only the first call does something. */
  back(): void
}

export class MemoryBudget {
  /**
   * `makeRoom` gives up what this Worker and the others only keep. With `checked` it throws when a Worker has given back more
   * than it had.
   */
  constructor(
    private readonly kernel: Kernel,
    private readonly makeRoom: () => void,
    private readonly limits: MemoryLimits = MEMORY,
    private readonly checked = false,
  ) {}

  /** `make` an instance that begins with `pages`. Throws a `RangeError` when there are none left, like an engine. */
  made(pages: number, make: () => Image): Image {
    if (!this.reserve(pages, this.mostFor(pages)))
      throw new RangeError("the programs of this page have no memory left")
    return this.counted(pages, make)
  }
  /** The same in a `memory` that another program has left. It is counted already. */
  madeIn(memory: WebAssembly.Memory, pages: number, make: () => Image): Image {
    const has = memory.buffer.byteLength / PAGE
    const missing = Math.max(0, pages - has)
    const isRoom = this.reserve(missing, this.mostFor(pages))
    return this.counted(isRoom ? has + missing : has, () => {
      if (!isRoom) throw new RangeError("the programs of this page have no memory left")
      memory.grow(missing)
      return make()
    })
  }
  private counted(pages: number, make: () => Image): Image {
    try {
      const image = make()
      const has = sizeOf(image)
      // What it has is given back when it goes. If that were more than was counted, the others could have too much.
      if (has !== pages)
        throw new WebAssembly.CompileError(`a memory of ${has} pages that says it has ${pages}`)
      return image
    } catch (error) {
      this.count(-pages)
      throw error
    }
  }
  /** Count `bytes` that are needed before a program runs. Undefined when there is no room. */
  hold(bytes: number): Held | undefined {
    // What is smaller than a page doesn't count, so that a script can start when others have taken everything.
    let pages = Math.floor(bytes / PAGE)
    if (pages > 0 && !this.orMakeRoom(pages, (most) => this.reserve(pages, most))) return undefined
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
  /**
   * Make a memory at least `missing` pages larger, for its program. It gets half as much again as it has grown since it
   * began, because WebKit copies every memory after the eighth at each step. A program that grows by one step at a time
   * would otherwise wait for the square of its size.
   */
  grow(image: Image, missing: number): boolean {
    const ahead = (sizeOf(image) + missing - image.program.first.pages) >> 1
    return this.add(image, missing + ahead) || this.add(image, missing)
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
  /** Whether a program of this size can be saved when it forks, if need be after everybody has made room. */
  hasRoom(pages: number): boolean {
    return this.orMakeRoom(pages, (most) => {
      const has = (): boolean => this.kernel.memoryHeld() + pages <= most
      return has() || (dropLarge() && has())
    })
  }
  /** `isRoom` hears how much all may have. The start of an instance gets a `RangeError` and does the same. */
  private orMakeRoom(pages: number, isRoom: (most: number) => boolean): boolean {
    const most = this.mostFor(pages)
    if (pages > most) return false
    for (let tries = 0; !isRoom(most); tries++) {
      if (tries === ROOM_TRIES) return false
      this.makeRoom()
    }
    return true
  }
  /** What this Worker only keeps for its next fork goes first. */
  private reserve(pages: number, most: number): boolean {
    return (
      this.kernel.reserveMemory(pages, most) ||
      (dropLarge() && this.kernel.reserveMemory(pages, most))
    )
  }
}
