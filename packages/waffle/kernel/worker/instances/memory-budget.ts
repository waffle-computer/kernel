/**
 * What all programs of a page may have together. Without a limit, one program can use up the tab, and everybody ends with
 * it. Each Worker counts its own in the tables, so the count is right when a Worker lives longer than its programs, and
 * also when it is ended. A dropped instance counts no more, though the browser frees its memory only when it collects.
 */
import { ForRoom, type Rounds, type Task, type Turns } from "../task/task.ts"
import type { WorkerKernel as Kernel } from "../task/binding.ts"
import type { MemoryLimits, MemoryRoom } from "../../tables/process.ts"
import { dropLarge, type Image, PAGE, type Program, sizeOf } from "../program.ts"
import { growAhead } from "../grow-ahead.ts"
import { isExhausted, mayPass, NoRoom, NotHeardYet, reasonOf } from "./refusal.ts"

export type { MemoryLimits } from "../../tables/process.ts"

/** 8 GiB, and 256 MiB of it for programs of up to 16 MiB. */
export const MEMORY: MemoryLimits = {
  pages: 1 << 17,
  spare: 1 << 12,
  small: 1 << 8,
  shared: 1 << 16,
}

/** How often somebody who needs memory asks all Workers to make room, and how long each time takes. */
interface Patience {
  readonly tries: number
  readonly waitMs: number
}
export const ROOM_TRIES = 8
const SHORT: Patience = { tries: ROOM_TRIES, waitMs: 25 }
/**
 * The same for a process that ends without it, because nobody can tell it any more that there is none. Also while Workers that the
 * page has ended still have their memories, which in Chromium takes up to two seconds. That is three seconds.
 */
export const LAST_TRIES = 30
const LONG: Patience = { tries: LAST_TRIES, waitMs: 100 }
/** The turns that still count. When a wait becomes a long one it begins anew, and that only once, so every wait has an end. */
const stillCounting = <T extends Turns>(turns: T | undefined, patience: Patience): T | undefined =>
  patience === LONG && !turns?.wasLong ? undefined : turns
/** What is left of them after the next one. */
const turnsAfter = (turns: Turns | undefined, patience: Patience): Turns => ({
  left: Math.min(turns?.left ?? Infinity, patience.tries) - 1,
  wasLong: patience === LONG || turns?.wasLong === true,
})

/** Memory that counts although no program has it. */
export interface Held {
  /** It is not needed any more. Only the first call does something. */
  back(): void
}

/** Where a call that waits for room keeps what it remembers. */
export interface Waiting {
  rounds: Rounds | undefined
}

/** Tries once to get memory. Undefined when it has that, or why not. */
export type Attempt = () => unknown

async function tried<Made extends object>(
  make: () => Promise<Made>,
): Promise<{ readonly made?: Made; readonly error?: unknown }> {
  try {
    return { made: await make() }
  } catch (error) {
    return { error }
  }
}

export class MemoryBudget {
  /**
   * `giveUp` drops what this Worker only keeps, and hears whether the engine had no memory. With `checked` it throws when a Worker
   * has given back more than it had.
   */
  constructor(
    private readonly kernel: Kernel,
    private readonly giveUp: (isExhausted: boolean) => void,
    readonly limits: MemoryLimits = MEMORY,
    private readonly checked = false,
  ) {}

  /** `make` an instance with a memory of its own. */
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
    if (this.memories >= most || !this.reserveIn(this.mostFor(1), 1)) return undefined
    try {
      return this.makeEmpty(maximum)
    } catch {
      return undefined
    }
  }
  /** The same for a program that can't do without. Throws when there is no room. */
  emptyFor(maximum: number | undefined): WebAssembly.Memory {
    this.need(1, this.mostFor(1))
    return this.makeEmpty(maximum)
  }
  /** Its page counts already. */
  private makeEmpty(maximum: number | undefined): WebAssembly.Memory {
    try {
      const limits = maximum === undefined ? { initial: 1 } : { initial: 1, maximum }
      const memory = new WebAssembly.Memory(limits)
      this.countMemories(1)
      return memory
    } catch (error) {
      this.count(-1)
      throw error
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
  /** The same for one on a shared memory, which has only its tables for itself. With `isKept` there is surely room for those. */
  madeOnShared({ tables }: Program, isKept: boolean, make: () => Image): Image {
    if (tables === 0) return make()
    if (!isKept) return this.counted(tables, make)
    this.count(tables)
    return this.making(tables, make)
  }
  /** `make` it with `pages` more. `all` is what it has then. */
  private counted(pages: number, make: () => Image, all = pages): Image {
    this.need(pages, this.mostFor(all))
    return this.making(pages, make)
  }
  private making(pages: number, make: () => Image): Image {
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
  /** Count `bytes` that are needed before a program runs, for a call of `p`. A number when there is no room, see `room`. */
  hold(p: Task, at: Waiting, bytes: number): Held | number {
    // What is smaller than a page doesn't count, so that a script can start when others have taken everything.
    const pages = Math.floor(bytes / PAGE)
    const most = this.mostFor(pages)
    const errno = pages === 0 ? 0 : this.room(p, at, () => this.claim(pages, most))
    return errno === 0 ? this.held(pages) : errno
  }
  /** The same for something that can be done later just as well. Undefined when there is no room now. */
  holdNow(bytes: number): Held | undefined {
    const pages = Math.floor(bytes / PAGE)
    return pages === 0 || this.reserve(pages, this.mostFor(pages)) ? this.held(pages) : undefined
  }
  private held(counted: number): Held {
    let pages = counted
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
   * Make a memory at least `missing` pages larger, for its program. It gets more than that only when as much again stays free, so
   * that another program, which asks for much at that moment, still finds half of the room.
   */
  grow(image: Image, missing: number): boolean {
    const { first, outside } = image.program
    const began = { initial: first.pages, maximum: outside?.maximum }
    return growAhead(began, sizeOf(image), missing, (pages) =>
      this.add(image, pages, pages > missing ? pages : 0),
    )
  }
  /** How much there may be of all shared memories, and of all that programs have, when one of them gets this large. */
  roomFor(pages: number): MemoryRoom {
    return { shared: this.limits.shared, all: this.mostFor(pages) }
  }
  /** Make it `pages` large, for a saved program that comes in. That was let in before, so it may have everything. */
  fit(image: Image, pages: number): void {
    const missing = pages - sizeOf(image)
    if (missing <= 0) return
    const { pages: all } = this.limits
    if (!this.reserve(missing, all)) throw this.tooMuch(pages, all)
    try {
      image.memory.grow(missing)
    } catch (error) {
      this.count(-missing)
      throw error
    }
  }
  /** What all programs may have together when one of them gets this large. */
  private mostFor(pages: number): number {
    const { pages: all, spare, small } = this.limits
    return pages > small ? all - spare : all
  }
  /** So many pages more, if `free` ones are left then. */
  private add(image: Image, pages: number, free: number): boolean {
    if (!this.reserve(pages, this.mostFor(sizeOf(image) + pages) - free)) return false
    try {
      image.memory.grow(pages)
      return true
    } catch {
      this.count(-pages)
      return false
    }
  }
  /**
   * Why `pages` more don't fit once `leaving` others have gone, or undefined when they do. `all` is what whoever gets them has
   * then.
   */
  refusal(pages: number, leaving = 0, all = pages): NoRoom | undefined {
    return this.refusalWithin(this.mostFor(all), pages, leaving)
  }
  /** The same for the `pages` of a new instance that a saved program goes on in, see `fit`. So many of them count `already`. */
  refusalToFit(pages: number, already: number): NoRoom | undefined {
    return this.refusalWithin(this.limits.pages, pages, already)
  }
  private refusalWithin(most: number, pages: number, leaving = 0): NoRoom | undefined {
    const { kernel } = this
    const fits = (): boolean => kernel.memoryHeld() + kernel.sharedHeld() + pages - leaving <= most
    return fits() || (dropLarge() && fits()) ? undefined : this.tooMuch(pages, most)
  }
  /**
   * 0 once an `attempt` has got what a call of `p` needs. `BLOCK` while the other Workers give up what they only keep. Made again
   * after that, the call asks them once more, until they have nothing left to give. Then it answers why there is no room, and at
   * once when there will never be any. The engine may have collected garbage after each round, whoever has given up something.
   *
   * With `isLast` nobody can tell `p` that there is none, and it ends without it. So it also waits for others to end.
   */
  room(p: Task, at: Waiting, attempt: Attempt, isLast = false): number {
    const { kernel } = this
    const { rounds } = at
    at.rounds = undefined
    const before = attempt()
    if (before === undefined) return 0
    if (!mayPass(before)) return -reasonOf(before)
    if (rounds && performance.now() < rounds.until)
      return this.waitFor(p, at, rounds, ForRoom.GOES_ON)
    // Also what this Worker keeps only since the last round.
    this.giveUp(isExhausted(before))
    const why = attempt()
    if (why === undefined) {
      // The engine had none, so the next one it refuses may be another Worker.
      if (isExhausted(before)) kernel.starve(true)
      return 0
    }
    const patience = isLast ? LONG : this.patienceAfter(why)
    const counting = stillCounting(rounds, patience)
    const isOver = counting && (counting.left === 0 || kernel.memoryHeld() >= counting.held)
    if (isOver || !mayPass(why)) return -reasonOf(why)
    kernel.starve(isExhausted(why))
    const canChange = isLast || isExhausted(why) || why instanceof NotHeardYet
    const next = {
      ...turnsAfter(counting, patience),
      held: canChange ? Infinity : kernel.memoryHeld(),
      until: performance.now() + patience.waitMs,
    }
    return this.waitFor(p, at, next, rounds ? ForRoom.GOES_ON : ForRoom.BEGINS)
  }
  /** Only the engine gets something back when a Worker goes that the page has ended. */
  private patienceAfter(why: unknown): Patience {
    return isExhausted(why) && this.kernel.leavingWorkers() > 0 ? LONG : SHORT
  }
  /**
   * The same for work that takes its time, and that several processes may wait for: what `make` makes, once the engine has memory for
   * it. They share these rounds. After one that failed `mayComeLater` says whether another is worth it. Each step takes its time, and
   * once it is not `isWanted` any more nobody gives up something for it. Throws what the last one threw.
   */
  async roomToMake<Made extends object>(
    make: () => Promise<Made>,
    isWanted: () => boolean,
    mayComeLater: (error: unknown) => boolean,
  ): Promise<Made> {
    let turns: Turns | undefined
    for (let round = 0; ; round++) {
      const { made, error } = await tried(make)
      if (made !== undefined) {
        // As in `room`: what this Worker gave up was enough.
        if (round === 1 && isWanted()) this.kernel.starve(true)
        return made
      }
      const patience = this.patienceAfter(error)
      const counting = stillCounting(turns, patience)
      if (counting?.left === 0 || !isWanted() || !mayComeLater(error)) throw error
      // After the first try this Worker only gives up something itself.
      if (round > 0) {
        turns = turnsAfter(counting, patience)
        await this.othersMakeRoom(patience.waitMs)
      }
      if (!isWanted()) throw error
      this.giveUp(true)
    }
  }
  private async othersMakeRoom(waitMs: number): Promise<void> {
    this.kernel.starve(true)
    await new Promise<void>((goOn) => void setTimeout(goOn, waitMs))
  }
  private waitFor(p: Task, at: Waiting, rounds: Rounds, needsRoom: ForRoom): number {
    at.rounds = rounds
    p.needsRoom = needsRoom
    p.deadline = rounds.until
    return this.kernel.blockUntil(p.slot)
  }
  /** `isForGood` when they don't fit even when no program has a memory of its own, and none is kept. */
  private tooMuch(pages: number, most: number): NoRoom {
    return new NoRoom(pages + this.kernel.sharedMade() > most)
  }
  private need(pages: number, most: number): void {
    const why = this.claim(pages, most)
    if (why) throw why
  }
  /** Counts them, or answers why not. */
  private claim(pages: number, most: number): NoRoom | undefined {
    return this.reserve(pages, most) ? undefined : this.tooMuch(pages, most)
  }
  /** What this Worker only keeps for its next fork goes first. */
  private reserve(pages: number, most: number): boolean {
    return this.reserveIn(most, pages) || (dropLarge() && this.reserveIn(most, pages))
  }
  /**
   * It looks first, because `reserveMemory` counts the pages before it knows whether they fit. Beside a program that keeps asking
   * for too much, others would be refused what is there. Two that fit alone but not together may still both be refused when they
   * ask at the same moment.
   */
  private reserveIn(most: number, pages: number): boolean {
    const { kernel } = this
    const has = kernel.memoryHeld() + kernel.sharedHeld()
    return has + pages <= most && kernel.changes.reserveMemory(pages, most)
  }
}
