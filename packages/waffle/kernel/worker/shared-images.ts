/**
 * What one Worker keeps for programs with threads: the shared memories that it has, and instances on them.
 *
 * An engine may never give a shared memory back, so a memory is used again for the next program, whichever that is.
 * The kernel's table says which process has which memory. An instance is bound to one memory, and is kept for the next
 * time that the same program, or another thread of it, runs there.
 */
import { PROGRAM_MAX_MEMORY_PAGES } from "../../memory/shared-memory-limits.ts"
import { type Kernel, MAX_MEMORIES, NONE } from "../core.ts"
import type { MemoryBudget } from "./instances/memory-budget.ts"
import { hasNoMemory, NoRoom, NotHeardYet } from "./instances/refusal.ts"
import type { HostOptions } from "./options.ts"
import { type Image, PAGE, type Program, type SharedMemory } from "./program.ts"
import { onSharedMemory, reservedFor } from "./settled.ts"
import type { SharedAllowance } from "./instances/shared-allowance.ts"

/** A shared memory as one Worker sends it to the others. */
export type KnownMemory = Pick<SharedMemory, "number" | "memory" | "most">
/**
 * What a program with threads may have. That is the same for nearly all of them, so that the next program can use a memory
 * again. One that begins with more has said how much it may need, and gets a memory that no small program has afterwards: that
 * one would have to clear gigabytes.
 */
export const mostOf = ({ first }: Program): number => first.most ?? PROGRAM_MAX_MEMORY_PAGES
const isLarge = ({ first }: Program): boolean => first.most !== undefined
/** Whether `program` can run in a memory that somebody else has had. A large one may have to do with less than it may have. */
export const suits = ({ most }: Pick<SharedMemory, "most">, program: Program): boolean =>
  isLarge(program) ? most >= program.first.pages : most === PROGRAM_MAX_MEMORY_PAGES
const KEPT_IMAGES = 12
/** What a process gets. In a memory that is not new, what was there before still is. */
interface Given {
  readonly memory: SharedMemory
  readonly isNew: boolean
}

/** A shared memory in which a program may have `most` pages. */
export function makeMemory(initial: number, most: number): WebAssembly.Memory {
  return new WebAssembly.Memory({ initial, maximum: reservedFor(most), shared: true })
}

export class SharedImages {
  private readonly memories = new Map<number, SharedMemory>()
  /** The one used last is at the end. */
  private readonly idle: Image[] = []
  readonly counts = { made: 0, reused: 0, memories: 0 }

  /** Large programs of which the page knows already that they got less than they may have. */
  private readonly told = new WeakSet<Program>()

  /** Without an `allowance` the page has no limit. */
  constructor(
    private readonly kernel: Kernel,
    private readonly budget: Pick<MemoryBudget, "share" | "madeOnShared" | "count">,
    private readonly tell: Pick<HostOptions, "shareMemory" | "diagnostic">,
    private readonly allowance?: SharedAllowance,
  ) {}

  /** What all of them take, in pages, also those that no program has now. */
  get held(): number {
    let pages = 0
    for (const { memory } of this.memories.values()) pages += pagesIn(memory)
    return pages
  }

  /** Whether the page's limit has room for the memory of a program of which nobody knows yet whether it has threads. */
  get isAmple(): boolean {
    return this.allowance?.has(reservedFor(PROGRAM_MAX_MEMORY_PAGES)) ?? true
  }

  /** Another Worker, or the page, has made this memory. */
  learn(shared: KnownMemory): void {
    this.add(shared)
    this.kernel.learnMemory(shared.number)
  }
  private add({ number, memory, most }: KnownMemory): SharedMemory {
    const { kernel } = this
    let had = 0
    const reserve = (pages: number): void => void (had = this.grow(memory, pages))
    const known: SharedMemory = {
      number,
      memory,
      most,
      size: {
        get value() {
          return kernel.memoryPages(number)
        },
        set value(pages: number) {
          kernel.setMemoryPages(number, pages)
        },
      },
      sizeAt: kernel.memorySizeAt(number),
      makeOn: (make) => onSharedMemory(memory, most, make),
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
   * How many pages lack for the first size of `program`, when it may take a memory that nobody has or the one with the number
   * `leaving`. Another Worker may know more of them.
   */
  missingFor(program: Program, leaving: number): number {
    return Math.max(0, program.first.pages - (this.largestFor(program, leaving) ?? 0))
  }
  /** Why the page has no room for the memory of `program`, when that would be a new one. */
  refusalFor(program: Program, leaving: number): NoRoom | undefined {
    if (this.largestFor(program, leaving) !== undefined) return undefined
    const { pages } = program.first
    const least = reservedFor(isLarge(program) ? pages : mostOf(program))
    return !this.allowance || this.allowance.has(least) ? undefined : this.overLimit(least)
  }
  private largestFor(program: Program, leaving: number): number | undefined {
    const pages = Array.from(this.memories.values())
      .filter((known) => suits(known, program))
      .filter(({ number }) => number === leaving || this.kernel.isFreeMemory(number))
      .map(({ memory }) => pagesIn(memory))
    return pages.length === 0 ? undefined : Math.max(...pages)
  }
  /**
   * The memory of the process `home`, which gets one if it has none. `program` begins with `pages` there. When the browser or the
   * page doesn't have the most that a large program may have, that one gets what it begins with, and can't grow.
   */
  memoryFor(program: Program, home: number, pages: number): Given {
    const own = this.kernel.memoryOf(home)
    if (own !== NONE) return { memory: this.get(own), isNew: false }
    const most = mostOf(program)
    try {
      return this.takeOrMake(program, home, pages, most)
    } catch (error) {
      if (most === pages || !isLarge(program) || !hasNoMemory(error)) throw error
      const given = this.takeOrMake(program, home, pages, pages)
      this.tellOfLess(program, given.memory, error)
      return given
    }
  }
  private takeOrMake(program: Program, home: number, pages: number, most: number): Given {
    const kept = this.takeKept(program, home, most)
    if (kept) return { memory: kept, isNew: false }
    return { memory: this.makeNew(home, pages, most), isNew: true }
  }
  /** A memory that nobody has and that may have `most` pages, if possible one on which `program` has an instance here. */
  private takeKept(program: Program, home: number, most: number): SharedMemory | undefined {
    const { kernel } = this
    const isUseful = (known: SharedMemory): boolean => suits(known, program) && known.most >= most
    const useful = bitsOf(
      Array.from(this.memories.values()).filter(
        (known) => isUseful(known) && kernel.isFreeMemory(known.number),
      ),
    )
    if (useful === 0) return undefined
    const kept = bitsOf(this.idle.filter((image) => image.program === program))
    const number = kernel.takeMemory(home, kept & useful || useful)
    if (number === NONE) return undefined
    const memory = this.get(number)
    if (isUseful(memory)) return memory
    // Another Worker was faster, and the kernel gave one of those that were left.
    kernel.releaseMemory(home)
    return undefined
  }
  private makeNew(home: number, pages: number, most: number): SharedMemory {
    const make = (): WebAssembly.Memory => this.allowed(most, () => makeMemory(pages, most))
    const memory = this.budget.share(pages, pages, make)
    const number = this.kernel.addMemory(home, most)
    if (number === NONE) throw new Error("too many programs with threads")
    this.counts.memories++
    const known = { number, memory, most }
    this.tell.shareMemory?.(known)
    return this.add(known)
  }
  /** `make` a memory for `most` pages. Before that they count for the page's limit. */
  private allowed(most: number, make: () => WebAssembly.Memory): WebAssembly.Memory {
    const { allowance } = this
    const pages = reservedFor(most)
    if (allowance?.take(pages) === false) throw this.overLimit(pages)
    try {
      return make()
    } catch (error) {
      allowance?.giveBack(pages)
      throw error
    }
  }
  private overLimit(pages: number): NoRoom {
    const isUnheard = (number: number): boolean =>
      !this.memories.has(number) && this.kernel.isFreeMemory(number)
    const comes = Array.from({ length: MAX_MEMORIES }, (_, number) => number).some(isUnheard)
    const why = `the page's limit has no room for a shared memory of ${pages} pages`
    return comes ? new NotHeardYet(why) : new NoRoom(true, why)
  }
  private tellOfLess(program: Program, { most }: SharedMemory, why: unknown): void {
    if (this.told.has(program)) return
    this.told.add(program)
    const { name } = program
    this.tell.diagnostic?.(`${name} gets ${most} of ${mostOf(program)} pages: ${String(why)}\n`)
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
/** A set of memories, as the kernel takes it. */
const bitsOf = (memories: readonly Pick<SharedMemory, "number">[]): number =>
  memories.reduce((all, { number }) => all | (1 << number), 0)
const pagesIn = ({ buffer }: WebAssembly.Memory): number => buffer.byteLength / PAGE
