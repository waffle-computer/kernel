/**
 * Reserves instances for processes that still have another one. So a call that starts a program or forks can say that there is no
 * memory while whoever has made it is there to hear it. How long somebody waits for some is for `MemoryBudget`.
 */
import { BLOCK } from "../../abi/calls.ts"
import { ENOMEM } from "../../abi/wire.ts"
import { type Kernel, NONE, type Task } from "../../core.ts"
import { type Image, pagesOf, type Program, weightOf } from "../program.ts"
import { MOST_PAGES } from "../shared-images.ts"
import type { Instances } from "./instances.ts"
import type { Attempt, MemoryBudget, Waiting } from "./memory-budget.ts"
import { isExhausted } from "./refusal.ts"

/** What a new instance of `program` counts with a memory of its own, in pages. */
const newOf = ({ first, tables }: Program): number => first.pages + tables

export class Room {
  /**
   * So many pages the engine itself has refused here, and has given nobody as many since. The budget says nothing about that, so a
   * fork reserves an instance then instead of asking it.
   */
  private refused = Infinity
  /** Why the last attempt has failed. */
  private failure: unknown
  private readonly reserved = new Map<Task, Image>()
  private readonly budget: MemoryBudget

  constructor(
    private readonly kernel: Kernel,
    private readonly instances: Instances,
    private readonly diagnostic: ((text: string) => void) | undefined,
  ) {
    this.budget = instances.budget
  }

  /** Whether there is room for a program of which nobody knows yet how large it is. Hardly any begins with more. */
  get isAmple(): boolean {
    return this.refused === Infinity && !this.budget.refusal(MOST_PAGES)
  }

  // Instances

  /** The one that `p` has reserved for `program`. */
  take(p: Task, program: Program): Image | undefined {
    const image = this.reserved.get(p)
    if (image?.program !== program) return undefined
    this.reserved.delete(p)
    return image
  }
  has(p: Task): boolean {
    return this.reserved.has(p)
  }
  /** Whether `p` has reserved one on a shared memory. */
  hasShared(p: Task): boolean {
    return (this.reserved.get(p)?.number ?? NONE) !== NONE
  }
  /** `p` needs it no more. */
  drop(p: Task): void {
    const image = this.reserved.get(p)
    if (!image) return
    this.reserved.delete(p)
    this.instances.give(image)
    if (image.number !== NONE) this.kernel.releaseMemory(p.slot)
  }
  /** Tries to reserve an instance for `program`, see `Instances.get`. */
  private reserve(p: Task, program: Program, pages = 0): unknown {
    if (this.reserved.get(p)?.program === program) return undefined
    this.drop(p)
    const needed = Math.max(pages, program.first.pages)
    const hadShared = this.kernel.memoryOf(p.slot) !== NONE
    try {
      this.reserved.set(p, this.instances.get(program, p, pages))
      if (needed >= this.refused) this.refused = Infinity
      return undefined
    } catch (error) {
      if (!hadShared) this.kernel.releaseMemory(p.slot)
      if (isExhausted(error)) this.refused = Math.min(this.refused, needed)
      return error
    }
  }
  /** `attempt`, and `told` can say why it has failed. */
  private noted(attempt: Attempt): Attempt {
    return () => {
      this.failure = attempt()
      return this.failure
    }
  }
  private told({ name }: Program, errno: number): number {
    if (errno !== 0 && errno !== BLOCK)
      this.diagnostic?.(`no instance of ${name}: ${String(this.failure)}\n`)
    this.failure = undefined
    return errno
  }

  // Exec

  /**
   * Reserves an instance for the next `program` of `p`, for a call of `caller`. 0, `BLOCK`, or why there is none. When
   * nobody gives up anything more and only one of the two fits into what all programs may have, nothing is reserved: the next
   * one begins once `p` has given its memory back, see `makeWay`.
   */
  toBecome(p: Task, program: Program, caller: Task, at: Waiting): number {
    const attempt = this.noted(() => this.reserveNext(p, program))
    const errno = this.budget.room(caller, at, attempt)
    if (errno === -ENOMEM && this.fitsOnlyAfter(p, program)) return 0
    return this.told(program, errno)
  }
  private reserveNext(p: Task, program: Program): unknown {
    const { image } = p
    if (!program.shared || !image || image.number === NONE) return this.reserve(p, program)
    const lender = image.lenders.at(-1)
    // It keeps its memory, which only has to be large enough.
    if (!lender) return this.growFor(image, program)
    // A process has only one shared memory. The one that it has borrowed goes back first.
    const { kernel } = this
    kernel.passMemory(p.home, lender.proc.home)
    const why = this.reserve(p, program)
    if (why !== undefined) kernel.passMemory(lender.proc.home, p.home)
    return why
  }
  private growFor({ memory }: Image, { first }: Program): unknown {
    try {
      this.instances.shared.grow(memory, first.pages)
      return undefined
    } catch (error) {
      return error
    }
  }
  /** The same when another Worker starts it, which gets the instance there. */
  toBecomeElsewhere(p: Task, program: Program, caller: Task, at: Waiting): number {
    const attempt = this.noted(() => this.refusalElsewhere(p, program))
    return this.told(program, this.budget.room(caller, at, attempt))
  }
  fitsElsewhere(p: Task, program: Program): boolean {
    return this.refusalElsewhere(p, program) === undefined
  }
  /** All Workers have one amount of memory together. */
  private refusalElsewhere(p: Task, program: Program): unknown {
    const { budget, instances } = this
    const { image } = p
    const { first, shared, tables } = program
    if (!shared) return budget.refusal(newOf(program), this.leavingWith(p))
    const own = image?.lenders.length === 0 ? image.number : NONE
    const missing = instances.shared.missingFor(first.pages, own)
    return budget.refusalToShare(missing) ?? budget.refusal(missing + tables, this.leavingWith(p))
  }
  /** Whether all programs together have too much for `program` as long as `p` has its memory. */
  private fitsOnlyAfter(p: Task, program: Program): boolean {
    const isInTheWay = !program.shared && this.budget.refusal(newOf(program)) !== undefined
    return isInTheWay && this.fitsElsewhere(p, program)
  }
  /** What goes when `p` becomes another program, in pages. A shared memory stays for others, and a borrowed one for its parent. */
  private leavingWith({ image }: Task): number {
    const isItsOwn = image !== undefined && image.number === NONE && image.lenders.length === 0
    return isItsOwn ? weightOf(image) : 0
  }
  /**
   * `p` becomes `program`, and nothing is reserved. When that fits only once the memory of `p` has gone, this Worker doesn't
   * keep it for later: whoever starts the program would have to ask for it, and somebody else could be faster.
   */
  makeWay(p: Task, program: Program): void {
    if (this.fitsOnlyAfter(p, program)) p.image!.spoiled = true
  }

  // Fork

  /**
   * 0 when `p` can fork, `BLOCK`, or why it can't. Its child goes on in `image`, and the memory of `p` is saved meanwhile. One
   * that `isApart` gets a memory of its own at once, so that is reserved here.
   */
  toFork(p: Task, image: Image, isApart: boolean): number {
    const { program, number } = image
    const pages = pagesOf(image)
    // A process has one shared memory, so the child has to be there before it can get its own.
    const reserves = number === NONE && (isApart || pages >= this.refused)
    const attempt = this.noted(() =>
      reserves
        ? this.reserveForFork(p, image, isApart)
        : this.budget.refusal(pages + program.tables),
    )
    return this.told(program, this.budget.room(p, p, attempt))
  }
  /**
   * The parent gets the one in which it goes on when its child stays, while it can still be told that there is none. It is saved
   * until then, and needs room for that too.
   */
  private reserveForFork(p: Task, image: Image, isApart: boolean): unknown {
    const pages = pagesOf(image)
    const why = this.reserve(p, image.program, pages)
    if (why !== undefined || isApart) return why
    const saving = this.budget.refusal(pages)
    if (saving) this.drop(p)
    return saving
  }
  /**
   * One for a program that `p` goes on with, or for its next one after the last is gone. With `pages` it had so many. Nobody can
   * tell it any more that there is none.
   */
  toGoOn(p: Task, program: Program, at: Waiting, pages?: number): number {
    const attempt = this.noted(() => this.reserve(p, program, pages))
    return this.told(program, this.budget.room(p, at, attempt, true))
  }
  /** One for a child whose parent can still hear that there is none, after it has waited for room. */
  toCopy(child: Task, program: Program, pages: number): Image | undefined {
    const attempt = this.noted(() => this.reserve(child, program, pages))
    this.told(program, attempt() === undefined ? 0 : -ENOMEM)
    return this.take(child, program)
  }
}
