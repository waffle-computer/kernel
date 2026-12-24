/**
 * What one Worker keeps for programs with threads: the shared memories that it has, and instances on them.
 *
 * An engine may never give a shared memory back, so a memory is used again for the next program, whichever that is.
 * The kernel's table says which process has which memory. An instance is bound to one memory, and is kept for the next
 * time that the same program, or another thread of it, runs there.
 */
import { type Kernel, MAX_WORKERS, NONE } from "../core.ts"
import { type Image, PAGE, type Program, type SharedMemory } from "./program.ts"
import { onSharedMemory } from "./settled.ts"

/** A shared memory as one Worker sends it to the others. */
export interface KnownMemory {
  readonly number: number
  readonly memory: WebAssembly.Memory
}
/** What a program with threads may have: 256 MiB, which is what the released programs ask for. */
export const MOST_PAGES = 4096
const KEPT_IMAGES = 12

/** The maximum of a shared memory in which a program may have `most` pages. `settled.ts` says what the others are for. */
export const reservedFor = (most: number): number => most + MAX_WORKERS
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
    private readonly share: (known: KnownMemory) => void,
  ) {}

  /** Another Worker, or the page, has made this memory. */
  learn({ number, memory }: KnownMemory): void {
    this.add(number, memory)
    this.kernel.learnMemory(number)
  }
  private add(number: number, memory: WebAssembly.Memory): SharedMemory {
    const { kernel } = this
    let had = 0
    const reserve = (pages: number): void => void (had = grow(memory, pages))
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
  /** The memory of the process `home`, which gets one if it has none. What was in it is still there. */
  memoryFor(program: Program, home: number): SharedMemory {
    const { kernel } = this
    const own = kernel.memoryOf(home)
    if (own !== NONE) return this.get(own)
    const free = kernel.takeMemory(home, (number) =>
      this.idle.some((image) => image.number === number && image.program === program),
    )
    if (free !== NONE) return this.get(free)
    const memory = makeMemory(program.first.pages, this.maximum)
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
  give(image: Image): void {
    if (image.spoiled || !image.program.again) return
    this.idle.push(image)
    if (this.idle.length > KEPT_IMAGES) this.idle.shift()
  }
}

/** Makes room for `pages`, and answers how many there were. Only those that it adds are sure to be zero. Throws a `RangeError` when the engine has none. */
export function grow(memory: WebAssembly.Memory, pages: number): number {
  let had = pagesIn(memory)
  if (had >= pages) return had
  // Another Worker may have done it, and this one has not been told yet.
  memory.grow(0)
  had = pagesIn(memory)
  if (had >= pages) return had
  try {
    memory.grow(pages - had)
  } catch (error) {
    if (pagesIn(memory) < pages) throw error
  }
  return had
}
const pagesIn = ({ buffer }: WebAssembly.Memory): number => buffer.byteLength / PAGE
