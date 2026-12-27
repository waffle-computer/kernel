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
import { type SharedAllowance, unlimited } from "./instances/shared-allowance.ts"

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
/** What somebody asks about before it needs it. */
export interface Wanted {
  readonly program: Program
  /** So many pages it has there from the beginning. */
  readonly pages: number
  /** So many processes need a memory each. */
  readonly count: number
}
/** What becomes free for that when whoever asks leaves its program. */
export interface Leaving {
  /** The number of a memory, or `NONE`. */
  readonly number: number
  /** What was kept for a new one: so many pages that it may have, and so many that it has at first. */
  readonly most: number
  readonly pages: number
}
export const NOTHING: Leaving = { number: NONE, most: 0, pages: 0 }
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
  /** What was kept for the process that gets a memory right now. */
  private using = NOTHING

  /** Large programs of which the page knows already that they got less than they may have. */
  private readonly told = new WeakSet<Program>()

  constructor(
    private readonly kernel: Kernel,
    private readonly budget: Pick<
      MemoryBudget,
      "share" | "refusalToShare" | "madeOnShared" | "count"
    >,
    private readonly tell: Pick<HostOptions, "shareMemory" | "diagnostic">,
    private readonly allowance: SharedAllowance = unlimited(),
  ) {}

  /** What all of them take, in pages, also those that no program has now. */
  get held(): number {
    let pages = 0
    for (const { memory } of this.memories.values()) pages += pagesIn(memory)
    return pages
  }

  /** Whether the page's limit has room for the memory of a program of which nobody knows yet whether it has threads. */
  isAmpleAfter(leaving: Leaving): boolean {
    return this.allowance.has(reservedFor(PROGRAM_MAX_MEMORY_PAGES) - leaving.most)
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
   * How many pages lack for what is `wanted`, when that may take memories that nobody has or the one that is `leaving`. Another
   * Worker may know more of them.
   */
  missingFor(wanted: Wanted, leaving: Leaving): number {
    const free = this.freeFor(wanted, leaving)
    let missing = 0
    for (let i = 0; i < wanted.count; i++) missing += Math.max(0, wanted.pages - (free[i] ?? 0))
    return missing
  }
  /** Why there is no room for what is `wanted`, by the page's limit and by that of all shared memories. */
  refusalFor(wanted: Wanted, leaving: Leaving): NoRoom | undefined {
    const { program, pages, count } = wanted
    const made = count - this.freeFor(wanted, leaving).length
    const least = made * reservedFor(isLarge(program) ? pages : mostOf(program)) - leaving.most
    if (made > 0 && !this.allowance.has(least)) return this.overLimit(least)
    return this.refusalToShare(this.missingFor(wanted, leaving) - leaving.pages)
  }
  /** What is kept for forks counts too. It may come back. */
  private refusalToShare(missing: number): NoRoom | undefined {
    const kept = this.allowance.kept - this.using.pages
    const why = this.budget.refusalToShare(missing + kept)
    return why && kept > 0 ? new NoRoom(false) : why
  }
  /**
   * Keeps for the process `home` what it needs to go on with `pages` in another memory: one that nobody has, or room for a new one.
   * A new one is not made yet, because no engine gives it back, and a child that never waits needs none.
   */
  keepRoom(program: Program, home: number, pages: number): Leaving | NoRoom {
    const why = this.refusalFor({ program, pages, count: 1 }, NOTHING)
    if (why) return why
    const most = isLarge(program) ? pages : mostOf(program)
    const known = this.takeKept(program, home, pages, most)
    const missing = Math.max(0, pages - (known ? pagesIn(known.memory) : 0))
    const kept = { number: known?.number ?? NONE, most: known ? 0 : reservedFor(most) }
    const isKept = this.allowance.keep(this.kernel.worker, kept.most, missing)
    return isKept ? { ...kept, pages: missing } : this.overLimit(kept.most)
  }
  giveUpRoom(home: number, { number, most, pages }: Leaving): void {
    this.allowance.keepNoMore(this.kernel.worker, most, pages)
    if (number !== NONE) this.kernel.releaseMemory(home)
  }
  /**
   * `make` something for a process with what was `kept` for it, which nobody else gets meanwhile. Afterwards nothing is kept for it any
   * more, but a memory that was free before is its own.
   */
  useRoom<Made>(kept: Leaving, make: () => Made): Made {
    this.using = kept
    try {
      return make()
    } finally {
      this.allowance.keepNoMore(this.kernel.worker, this.using.most, kept.pages)
      this.using = NOTHING
    }
  }
  /** How large the memories are that will do, the largest first. */
  private freeFor({ program, pages }: Wanted, leaving: Leaving): number[] {
    return Array.from(this.memories.values())
      .filter((known) => suits(known, program) && known.most >= pages)
      .filter(({ number }) => number === leaving.number || this.kernel.isFreeMemory(number))
      .map(({ memory }) => pagesIn(memory))
      .toSorted((one, other) => other - one)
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
    const kept = this.takeKept(program, home, pages, most)
    if (kept) return { memory: kept, isNew: false }
    return { memory: this.makeNew(home, pages, most), isNew: true }
  }
  /**
   * A memory that nobody has and that may have `most` pages, if possible one with `pages` and one on which `program` has an instance
   * here. When none has so many, the largest one has to grow least.
   */
  private takeKept(
    program: Program,
    home: number,
    pages: number,
    most: number,
  ): SharedMemory | undefined {
    const { kernel } = this
    const isUseful = (known: SharedMemory): boolean => suits(known, program) && known.most >= most
    const all = Array.from(this.memories.values())
      .filter((known) => isUseful(known) && kernel.isFreeMemory(known.number))
      .toSorted((one, other) => pagesIn(other.memory) - pagesIn(one.memory))
    if (all.length === 0) return undefined
    const large = all.filter(({ memory }) => pagesIn(memory) >= pages)
    const useful = bitsOf(large.length > 0 ? large : all.slice(0, 1))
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
    const memory = this.share(pages, pages, make)
    const number = this.kernel.addMemory(home, most)
    if (number === NONE) throw new Error("too many programs with threads")
    this.counts.memories++
    const known = { number, memory, most }
    this.tell.shareMemory?.(known)
    return this.add(known)
  }
  private share<Made>(missing: number, pages: number, make: () => Made): Made {
    const why = this.refusalToShare(missing)
    if (why) throw why
    return this.budget.share(missing, pages, make)
  }
  /** `make` a memory for `most` pages. Before that they count for the page's limit. */
  private allowed(most: number, make: () => WebAssembly.Memory): WebAssembly.Memory {
    const { allowance, using } = this
    const pages = reservedFor(most)
    const missing = pages - using.most
    if (!allowance.take(missing)) throw this.overLimit(pages)
    try {
      const memory = make()
      allowance.spend(this.kernel.worker, using.most)
      this.using = { ...using, most: 0 }
      return memory
    } catch (error) {
      allowance.giveBack(missing)
      throw error
    }
  }
  private overLimit(pages: number): NoRoom {
    const isUnheard = (number: number): boolean =>
      !this.memories.has(number) && this.kernel.isFreeMemory(number)
    const comes = Array.from({ length: MAX_MEMORIES }, (_, number) => number).some(isUnheard)
    const why = `the page's limit has no room for ${pages} pages of shared memory`
    return comes ? new NotHeardYet(why) : new NoRoom(this.allowance.kept === 0, why)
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
    if (had < pages) this.share(pages - had, pages, () => enlarge(memory, pages))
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
