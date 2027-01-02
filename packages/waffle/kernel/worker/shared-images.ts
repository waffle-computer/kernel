/**
 * What one Worker keeps for programs with threads: the shared memories that it has, and instances on them.
 *
 * An engine may never give a shared memory back, so a memory is used again for the next program, whichever that is.
 * The kernel's table says which process has which memory. An instance is bound to one memory, and is kept for the next
 * time that the same program, or another thread of it, runs there.
 */
import { PROGRAM_MAX_MEMORY_PAGES } from "../../memory/shared-memory-limits.ts"
import type { WorkerKernel as Kernel } from "./task/binding.ts"
import { MAX_MEMORIES, MemoryState, NONE } from "../tables/layout.ts"
import type { MemoryNeeds, MemoryRow } from "../tables/process.ts"
import { Threads } from "./instances/threads.ts"
import type { MemoryBudget } from "./instances/memory-budget.ts"
import { hasNoMemory, NoRoom, NotHeardYet } from "./instances/refusal.ts"
import type { HostOptions } from "./options.ts"
import { dropLarge, type Image, PAGE, type Program, type SharedMemory } from "./program.ts"
import { onSharedMemory, reservedFor } from "./settled.ts"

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
/** The power of two that comes after `pages`. */
const doubled = (pages: number): number => 2 ** (32 - Math.clz32(pages))
/**
 * How much to ask for, one after the other, for a `program` that has `pages`. One that `goesOn` after a fork, or is the copy for a child,
 * would need a new memory each time if it got just those and grew between two forks. So the next power of two comes before them. One
 * that only starts may never fork, and leaves that room to others.
 */
function sizesFor(program: Program, pages: number, goesOn: boolean): number[] {
  const most = mostOf(program)
  if (!isLarge(program)) return [most]
  // In a memory that a larger program has left it may have grown past its own maximum.
  if (pages >= most) return [pages]
  const next = doubled(pages)
  return goesOn && next < most ? [most, next, pages] : [most, pages]
}
const KEPT_IMAGES = 12
/** What a program needs there: so many pages at first, and so many that it may have when the memory is new. */
export interface Wanted {
  readonly program: Program
  readonly pages: number
  readonly most: number
}
/** That of `program` when it begins, or goes on with `pages` after a fork. A large one may have to do with those. */
export const wantedBy = (program: Program, pages = program.first.pages): Wanted => ({
  program,
  pages,
  most: isLarge(program) ? pages : mostOf(program),
})
/** So many pages more than a program may have there the engine may add to each memory. */
const SPARE = reservedFor(0)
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
  private readonly active = new Map<number, Threads>()
  private readonly memories = new Map<number, SharedMemory>()
  /** The one used last is at the end. */
  private readonly idle: Image[] = []
  readonly counts = { made: 0, reused: 0, memories: 0 }
  /** Somebody else may need what is kept now, so it has to stay enough for that too. */
  private alsoFor: Wanted | undefined
  /** Large programs of which the page knows already that they got less than they may have. */
  private readonly told = new WeakSet<Program>()

  constructor(
    private readonly kernel: Kernel,
    private readonly budget: Pick<MemoryBudget, "limits" | "roomFor" | "madeOnShared" | "count">,
    private readonly tell: Pick<HostOptions, "shareMemory" | "diagnostic">,
  ) {}

  /** Another Worker, or the page, has made this memory. */
  learn(shared: KnownMemory): void {
    this.add(shared)
    this.kernel.changes.learnMemory(shared.number)
  }
  private add({ number, memory, most }: KnownMemory): SharedMemory {
    const { kernel } = this
    let had = 0
    const reserve = (pages: number): void => void (had = this.grow(number, pages))
    const notify = (): void => this.enlarge(number, memory, 1)
    const known: SharedMemory = {
      number,
      memory,
      most,
      size: {
        get value() {
          return kernel.memoryPages(number)
        },
        set value(pages: number) {
          kernel.changes.setMemoryPages(number, pages)
        },
      },
      sizeAt: kernel.memorySizeAt(number),
      makeOn: (make) => onSharedMemory(memory, most, make, notify),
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
  /** The memories that `program` can use when nobody has them, the largest first. `leaving` is one that somebody gives up for that. */
  private usefulFor({ program, pages, most }: Wanted, leaving = NONE): SharedMemory[] {
    const least = Math.max(pages, most)
    return Array.from(this.memories.values())
      .filter((known) => suits(known, program) && known.most >= least)
      .filter(({ number }) => number === leaving || this.isFree(number))
      .toSorted((one, other) => pagesIn(other.memory) - pagesIn(one.memory))
  }
  private isFree(number: number): boolean {
    return this.kernel.memoryAt(number).state === MemoryState.Free
  }
  /** How many pages lack for what is `wanted` in the largest of them. Another Worker may know more of them. */
  missingFor(wanted: Wanted, leaving: number): number {
    const [largest] = this.usefulFor(wanted, leaving)
    return Math.max(0, wanted.pages - (largest ? pagesIn(largest.memory) : 0))
  }
  /**
   * Why nobody can keep what is `wanted`, by a look at the tables. `leaving` is a memory that somebody gives up for that, or one that
   * is kept and that nobody needs then, or `NONE`.
   */
  refusalFor(wanted: Wanted, leaving: number): NoRoom | undefined {
    const isMade = this.usefulFor(wanted, leaving).length === 0
    const why = isMade ? this.refusalOfNew(wanted.most, leaving) : undefined
    if (why) return why
    const { shared } = this.budget.roomFor(wanted.pages)
    const missing = this.missingFor(wanted, leaving) + wanted.program.tables
    const has = this.kernel.sharedHeld() - this.keptIn(leaving)
    return has + missing > shared ? this.refused() : undefined
  }
  /** Why there can't be one memory more in which a program may have `most` pages, by the page's limit and by how many there may be. */
  refusalOfNew(most: number, leaving: number): NoRoom | undefined {
    const row = leaving === NONE ? undefined : this.kernel.memoryAt(leaving)
    const isBack = row?.state === MemoryState.Kept && row.size === 0
    const left = this.kernel.memoryLeft(SPARE) + (isBack ? row.most + SPARE : 0)
    if (left < reservedFor(most))
      return this.refused(`the page's limit has no room for ${most} pages of shared memory`)
    const hasRow = isBack || this.rows.some(({ state }) => state === MemoryState.None)
    return hasRow ? undefined : this.refused("too many programs with threads")
  }
  /** So many pages count no more once nobody needs what is kept in `memory`. */
  keptIn(memory: number): number {
    if (memory === NONE) return 0
    const { size, counts } = this.kernel.memoryAt(memory)
    return counts - size
  }
  private get rows(): MemoryRow[] {
    return Array.from({ length: MAX_MEMORIES }, (_, number) => this.kernel.memoryAt(number))
  }
  /** What is kept for some may come back, and a memory that this Worker has not heard of can be free. */
  private refused(why?: string): NoRoom {
    const { rows } = this
    const isUnheard = ({ state }: MemoryRow, number: number): boolean =>
      state === MemoryState.Free && !this.memories.has(number)
    if (rows.some(isUnheard)) return new NotHeardYet(why)
    return new NoRoom(!rows.some(({ state }) => state === MemoryState.Kept), why)
  }
  /**
   * Keeps for the process of `slot` a memory with what is `wanted`: one that nobody has, or a row for a new one. That is not made yet,
   * because no engine gives it back, and a child that never waits needs none. Answers why there is no room, and then nothing is
   * changed.
   */
  keep(slot: number, wanted: Wanted): NoRoom | undefined {
    const { program } = wanted
    const { kernel, alsoFor = wanted } = this
    const pages = Math.max(wanted.pages, alsoFor.pages)
    const most = Math.max(wanted.most, alsoFor.most)
    const tables = Math.max(program.tables, alsoFor.program.tables)
    if (!this.canChange(kernel.keptFor(slot), wanted)) kernel.changes.giveUpMemory(slot)
    const useful = bitsOf(this.usefulFor({ program, pages, most }))
    const preferred = bitsOf(this.idle.filter((image) => image.program === program))
    const needs: MemoryNeeds = { useful, preferred, pages, most, spare: SPARE, tables }
    const room = this.budget.roomFor(pages)
    const isKept = (): boolean => kernel.changes.keepMemory(slot, needs, room)
    // What this Worker only keeps for its next fork goes first.
    if (isKept() || (dropLarge() && isKept())) return undefined
    return this.refusalFor(wanted, NONE) ?? new NoRoom(false)
  }
  /** What `run` keeps stays enough for what somebody else has `wanted` before. */
  beside<Result>(wanted: Wanted, run: () => Result): Result {
    this.alsoFor = wanted
    try {
      return run()
    } finally {
      this.alsoFor = undefined
    }
  }
  /** Whether what is kept in the memory `number` can become what is `wanted`. */
  canChange(number: number, { program, pages, most }: Wanted): boolean {
    if (number === NONE) return true
    const row = this.kernel.memoryAt(number)
    if (row.size === 0) return isLarge(program) === row.most > PROGRAM_MAX_MEMORY_PAGES
    return suits(row, program) && row.most >= Math.max(pages, isLarge(program) ? 0 : most)
  }
  /**
   * The memory of the process of `slot`, which is kept for it until a program begins there. `program` begins with `pages` there. When the
   * browser or the page doesn't have the most that a large program may have, that one gets less, see `sizesFor`. With `goesOn` it is
   * for a program that has forked, or for its child.
   */
  memoryFor(program: Program, slot: number, pages: number, goesOn: boolean): Given {
    const refusals: unknown[] = []
    for (const most of sizesFor(program, pages, goesOn)) {
      try {
        const given = this.keptOrMade(slot, { program, pages, most })
        this.tellOfLess(program, given.memory, refusals[0] ?? "a memory with less was free")
        return given
      } catch (error) {
        if (!hasNoMemory(error)) throw error
        refusals.push(error)
      }
    }
    throw refusals.at(-1)
  }
  private keptOrMade(slot: number, wanted: Wanted): Given {
    const why = this.keep(slot, wanted)
    if (why) throw why
    const number = this.kernel.keptFor(slot)
    const { size, most } = this.kernel.memoryAt(number)
    if (size === 0) return { memory: this.make(slot, number, wanted.pages, most), isNew: true }
    const memory = this.memories.get(number)
    // Another Worker had kept it, before the process came here.
    if (!memory) throw new NotHeardYet(`nobody has sent a memory for ${most} pages`)
    return { memory, isNew: false }
  }
  private make(slot: number, number: number, pages: number, most: number): SharedMemory {
    const memory = makeMemory(pages, most)
    this.kernel.changes.madeMemory(slot, pages)
    this.counts.memories++
    const known = { number, memory, most }
    this.tell.shareMemory?.(known)
    return this.add(known)
  }
  private tellOfLess(program: Program, { most }: SharedMemory, why: unknown): void {
    if (most >= mostOf(program) || this.told.has(program)) return
    this.told.add(program)
    const { name } = program
    this.tell.diagnostic?.(`${name} gets ${most} of ${mostOf(program)} pages: ${String(why)}\n`)
  }

  /** A memory is lent to one process. Only JSPI can have several of its stacks here.
   * Fork needs exclusive ownership, as do tables or segments reset cannot restore. */
  acquire(
    program: Program,
    memory: SharedMemory,
    isKept: boolean,
    make: () => Image,
    suspends: boolean,
  ): Image {
    const { number } = memory
    const live = this.active.get(number)
    if (live) {
      if (isKept || live.image.program !== program || live.image.spoiled)
        throw new Error("shared memory still in use")
      this.counts.reused++
      return live.take()
    }
    const image = this.take(program, number) ?? this.makeOn(program, memory, isKept, make)
    // A mapping entry keeps one thread's pending exchange across sleeps.
    if (
      !suspends ||
      !program.again ||
      program.fork ||
      image.place.entry ||
      program.registers === undefined
    )
      return image
    const threads = new Threads(image, program.registers)
    this.active.set(number, threads)
    return threads.take(isKept)
  }
  private take(program: Program, number: number): Image | undefined {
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
  /** With `isKept` its tables count already. */
  private makeOn(
    program: Program,
    { makeOn }: SharedMemory,
    isKept: boolean,
    make: () => Image,
  ): Image {
    this.counts.made++
    return this.budget.madeOnShared(program, isKept, () => makeOn(make))
  }
  /**
   * Exec publishes the free memory before its JSPI stack has unwound. Stop lending the old
   * instance first. Its last image keeps it out of the idle cache until the stack is gone.
   */
  release({ number, threads, place }: Image, slot: number): void {
    if (threads !== this.active.get(number) || (threads && !threads.alone(place.seat)))
      throw new Error("cannot release a shared memory with other callers")
    this.active.delete(number)
    this.kernel.changes.releaseMemory(slot)
  }
  give(image: Image): void {
    const { threads, number } = image
    if (threads) {
      if (!threads.leave(image)) return
      // A new program may already be using the same memory.
      if (this.active.get(number) === threads) this.active.delete(number)
      image = threads.image
    }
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
  grow(number: number, pages: number): number {
    const { memory } = this.get(number)
    const seen = pagesIn(memory)
    if (seen >= pages) return seen
    // The buffer may be stale after another thread grew it. On a retry, add only what is still missing.
    const had = memory.grow(0)
    if (had < pages) this.enlarge(number, memory, pages - had)
    return had
  }
  private enlarge(number: number, memory: WebAssembly.Memory, delta: number): void {
    const { kernel, budget } = this
    const isCounted = (): boolean => kernel.changes.countGrowth(number, delta, budget.limits)
    if (!isCounted() && !(dropLarge() && isCounted())) throw this.refused()
    try {
      memory.grow(delta)
    } catch (error) {
      kernel.changes.undoGrowth(number, delta)
      throw error
    }
  }
}

/** A set of memories, as the kernel takes it. */
const bitsOf = (memories: readonly Pick<SharedMemory, "number">[]): number =>
  memories.reduce((all, { number }) => all | (1 << number), 0)
const pagesIn = ({ buffer }: WebAssembly.Memory): number => buffer.byteLength / PAGE
