/**
 * What one Worker keeps for programs with threads: the shared memories that it has, and instances on them.
 *
 * An engine may never give a shared memory back, so a memory is used again for the next program, whichever that is.
 * The kernel's table says which process has which memory. An instance is bound to one memory, and is kept for the next
 * time that the same program, or another thread of it, runs there.
 */
import { type Kernel, NONE } from "../core.ts"
import type { MemoryBudget } from "./instances/memory-budget.ts"
import { type Image, PAGE, type Program, type SharedMemory } from "./program.ts"
import { onSharedMemory, reservedFor } from "./settled.ts"

/** A shared memory as one Worker sends it to the others. */
export interface KnownMemory {
  readonly number: number
  readonly memory: WebAssembly.Memory
}
/** What a program with threads may have: 256 MiB, which is what the released programs ask for. */
export const MOST_PAGES = 4096
const KEPT_IMAGES = 12

/** A shared memory in which a program may have `most` pages. */
export function makeMemory(initial: number, most: number): WebAssembly.Memory {
  return new WebAssembly.Memory({ initial, maximum: reservedFor(most), shared: true })
}

export class SharedImages {
  private readonly memories = new Map<number, SharedMemory>()
  /** The one used last is at the end. */
  private readonly idle: Image[] = []
  readonly counts = { made: 0, reused: 0, memories: 0 }

  constructor(
    private readonly kernel: Kernel,
    private readonly maximum: number,
    private readonly budget: Pick<MemoryBudget, "share" | "madeOnShared" | "count">,
    private readonly share: (known: KnownMemory) => void,
  ) {}

  /** What all of them take, in pages, also those that no program has now. */
  get held(): number {
    let pages = 0
    for (const { memory } of this.memories.values()) pages += pagesIn(memory)
    return pages
  }

  /** Another Worker, or the page, has made this memory. */
  learn({ number, memory }: KnownMemory): void {
    this.add(number, memory)
    this.kernel.learnMemory(number)
  }
  private add(number: number, memory: WebAssembly.Memory): SharedMemory {
    const { kernel } = this
    let had = 0
    const reserve = (pages: number): void => void (had = this.grow(memory, pages))
    const known: SharedMemory = {
      number,
      memory,
      size: {
        get value() {
          return kernel.memoryPages(number)
        },
        set value(pages: number) {
          kernel.setMemoryPages(number, pages)
        },
      },
      sizeAt: kernel.memorySizeAt(number),
      makeOn: (make) => onSharedMemory(memory, this.maximum, make),
      grow(pages, clear) {
        const from = kernel.growMemory(number, pages, reserve)
        if (from >= 0) clear(from * PAGE, Math.min(from + pages, had) * PAGE)
        return from
      },
    }
    this.memories.set(number, known)
    return known
  }
  get(number: number): SharedMemory {
    return this.memories.get(number)!
  }
  /**
   * How many pages lack for a program that begins with so many, when it may take a memory that nobody has or the one with the
   * number `leaving`. Another Worker may know more of them.
   */
  missingFor(pages: number, leaving: number): number {
    let most = 0
    for (const { number, memory } of this.memories.values())
      if (number === leaving || this.kernel.isFreeMemory(number))
        most = Math.max(most, pagesIn(memory))
    return Math.max(0, pages - most)
  }
  /** The memory of the process `home`, which gets one if it has none. What was in it is still there. */
  memoryFor(program: Program, home: number): SharedMemory {
    const { kernel } = this
    const own = kernel.memoryOf(home)
    if (own !== NONE) return this.get(own)
    const preferred = this.idle
      .filter((image) => image.program === program)
      .reduce((all, image) => all | (1 << image.number), 0)
    const free = kernel.takeMemory(home, preferred)
    if (free !== NONE) return this.get(free)
    const { pages } = program.first
    if (pages > this.maximum) throw new Error(`a shared memory of ${pages} pages`)
    const memory = this.budget.share(pages, pages, () => makeMemory(pages, this.maximum))
    const number = kernel.addMemory(home, this.maximum)
    if (number === NONE) throw new Error("too many programs with threads")
    this.counts.memories++
    this.share({ number, memory })
    return this.add(number, memory)
  }

  take(program: Program, number: number): Image | undefined {
    const at = this.idle.findLastIndex(
      (image) => image.program === program && image.number === number,
    )
    if (at < 0) return undefined
    const [image] = this.idle.splice(at, 1) as [Image]
    image.exports.__waffle_reset()
    for (const reset of image.resetCopies) reset()
    this.counts.reused++
    return image
  }
  make(program: Program, { makeOn }: SharedMemory, make: () => Image): Image {
    this.counts.made++
    return this.budget.madeOnShared(program, () => makeOn(make))
  }
  give(image: Image): void {
    if (image.spoiled || !image.program.again) return this.drop(image)
    this.idle.push(image)
    if (this.idle.length > KEPT_IMAGES) this.drop(this.idle.shift()!)
  }
  /** Nobody runs in it any more. */
  drop({ program: { tables } }: Image): void {
    if (tables > 0) this.budget.count(-tables)
  }
  /** Another Worker can't get a memory. Answers how many instances are gone. */
  makeRoom(): number {
    const gone = this.idle.splice(0)
    for (const image of gone) this.drop(image)
    return gone.length
  }
  /**
   * Makes room for `pages`, and answers how many there were. Only those that it adds are sure to be zero. Throws a
   * `RangeError` when the engine has none, or the programs may have no more.
   */
  grow(memory: WebAssembly.Memory, pages: number): number {
    if (pagesIn(memory) >= pages) return pagesIn(memory)
    // Another Worker may have done it, and this one has not been told yet.
    memory.grow(0)
    const had = pagesIn(memory)
    if (had < pages) this.budget.share(pages - had, pages, () => enlarge(memory, pages))
    return had
  }
}

function enlarge(memory: WebAssembly.Memory, pages: number): void {
  try {
    memory.grow(pages - pagesIn(memory))
  } catch (error) {
    if (pagesIn(memory) < pages) throw error
  }
}
const pagesIn = ({ buffer }: WebAssembly.Memory): number => buffer.byteLength / PAGE
