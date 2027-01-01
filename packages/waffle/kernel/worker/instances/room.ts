/**
 * Reserves instances for processes that still have another one. So a call that starts a program or forks can say that there is no
 * memory while whoever has made it is there to hear it. How long somebody waits for some is for `MemoryBudget`.
 */
import { PROGRAM_MAX_MEMORY_PAGES } from "../../../memory/shared-memory-limits.ts"
import { BLOCK } from "../../abi/calls.ts"
import { ENOMEM } from "../../abi/wire.ts"
import type { WorkerKernel as Kernel } from "../task/binding.ts"
import { NONE, THREAD_OVER } from "../../tables/layout.ts"
import type { Task } from "../task/task.ts"
import { type Image, pagesOf, type Program, sizeOf, type Snapshot, weightOf } from "../program.ts"
import { suits, wantedBy } from "../shared-images.ts"
import { comesBack } from "./kept-back.ts"
import type { Instances } from "./instances.ts"
import type { Attempt, MemoryBudget, Waiting } from "./memory-budget.ts"

/** What a new instance of `program` counts with a memory of its own, in pages. */
const newOf = ({ first, tables }: Program): number => first.pages + tables

/** Of so many programs that got no instance a Worker tells the page. Somebody can make new ones without end. */
const MOST_TOLD = 32

export class Room {
  /** Why the last attempt has failed. */
  private failure: unknown
  /** Programs of which the page knows already that there was no instance once. */
  private readonly known = new WeakSet<Program>()
  private told = 0
  private readonly reserved = new Map<Task, Image>()
  private readonly budget: MemoryBudget

  constructor(
    private readonly kernel: Kernel,
    private readonly instances: Instances,
    private readonly diagnostic: ((text: string) => void) | undefined,
  ) {
    this.budget = instances.budget
  }

  /** Whether there is room for the next program of `p` when nobody knows yet how large it is. Hardly any begins with more. */
  isAmpleFor(p: Task): boolean {
    const many = PROGRAM_MAX_MEMORY_PAGES
    const { instances, budget } = this
    const { shared } = instances
    const leaving = this.sharedLeavingWith(p)
    if (instances.mayRefuse(many) || budget.refusal(many, shared.keptIn(leaving))) return false
    return shared.refusalOfNew(many, leaving) === undefined
  }

  // Instances

  /**
   * The one that `p` has reserved for `program`. With `pages` a saved program goes on in it, and one that is smaller is of no
   * use: a program may grow after it has asked for the room of a fork, and does so itself to save a deep stack.
   */
  take(p: Task, program: Program, pages = 0): Image | undefined {
    if (!this.hasFor(p, program, pages)) {
      this.leave(p)
      return undefined
    }
    const image = this.reserved.get(p)
    this.reserved.delete(p)
    if (program.shared) this.kernel.changes.useMemory(p.slot)
    return image
  }
  /** A saved program needs all of its copies, and some may have come since `p` reserved the instance. Those need no new memory. */
  private hasFor(p: Task, program: Program, pages: number): boolean {
    const image = this.reserved.get(p)
    if (image?.program !== program || sizeOf(image) < pages) return false
    return pages === 0 || this.instances.getsCopies(image)
  }
  has(p: Task): boolean {
    return this.reserved.has(p)
  }
  /** `p` needs it no more, or what was kept for it. */
  drop(p: Task): void {
    this.leave(p)
    // A sibling may be waiting to fork. The kernel releases the reservation when the last thread leaves.
    if (p.over !== THREAD_OVER) this.kernel.changes.giveUpMemory(p.slot)
  }
  /** `p` goes on in another Worker. What is kept for it goes along. */
  leave(p: Task): void {
    const image = this.reserved.get(p)
    if (!image) return
    this.reserved.delete(p)
    this.instances.give(image)
  }
  /** Tries to reserve an instance for `program`, see `Instances.get`. */
  private reserve(p: Task, program: Program, pages = 0): unknown {
    if (this.hasFor(p, program, pages)) return undefined
    this.leave(p)
    const hadKept = this.kernel.keptFor(p.slot) !== NONE
    try {
      this.reserved.set(p, this.instances.get(program, p, pages))
      return undefined
    } catch (error) {
      if (!hadKept) this.kernel.changes.giveUpMemory(p.slot)
      return error
    }
  }
  /** `attempt`, and `answered` can say why it has failed. */
  private noted(attempt: Attempt): Attempt {
    return () => {
      this.failure = attempt()
      return this.failure
    }
  }
  private answered(program: Program, errno: number): number {
    if (errno !== 0 && errno !== BLOCK) this.tellPage(program)
    this.failure = undefined
    return errno
  }
  /** Only once for each program: one that asks again without a rest would write faster than the page can read. */
  private tellPage(program: Program): void {
    if (this.told === MOST_TOLD || this.known.has(program)) return
    this.told++
    this.known.add(program)
    this.diagnostic?.(`no instance of ${program.name}: ${String(this.failure)}\n`)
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
    return this.answered(program, errno)
  }
  private reserveNext(p: Task, program: Program): unknown {
    const { image } = p
    if (!program.shared || !image || image.number === NONE) return this.reserve(p, program)
    const lender = image.lenders.at(-1)
    return lender ? this.reserveInstead(p, lender, program) : this.keepFor(p, image, program)
  }
  /**
   * The parent of `p`, which is the `lender`, needs what is kept for it no more once it has its memory back. So `p` gets that for its
   * next `program`. It stays large enough for the parent, which gets it back when that program can't begin.
   */
  private reserveInstead(p: Task, { proc, pages }: Snapshot, program: Program): unknown {
    const { kernel, instances } = this
    const { shared } = instances
    const kept = kernel.keptFor(proc.slot)
    if (kept === NONE || !shared.canChange(kept, wantedBy(program))) return this.reserve(p, program)
    const wasFor = wantedBy(p.image!.program, pages)
    kernel.changes.passKept(proc.home, p.home)
    const why = shared.beside(wasFor, () => this.reserve(p, program))
    if (why === undefined) return undefined
    kernel.changes.passKept(p.home, proc.home)
    shared.keep(proc.slot, wasFor)
    return why
  }
  /** `p` keeps its shared memory, which only has to be large enough. One of the wrong kind goes back before it gets another. */
  private keepFor(p: Task, { number }: Image, program: Program): unknown {
    const { shared } = this.instances
    if (!suits(shared.get(number), program)) return this.refusalElsewhere(p, program)
    try {
      shared.grow(number, program.first.pages)
      return undefined
    } catch (error) {
      return error
    }
  }
  /** The same when another Worker starts it, which gets the instance there. See `keepBack`. */
  toBecomeElsewhere(
    p: Task,
    program: Program,
    caller: Task,
    at: Waiting,
    isStarting: () => boolean,
  ): number {
    const attempt = this.noted(
      () => this.refusalElsewhere(p, program) ?? this.keepBack(p, program, isStarting),
    )
    return this.answered(program, this.budget.room(caller, at, attempt))
  }
  /** The same without waiting. Nobody could tell `p` there that the engine has none, so where that may be, the answer is no. */
  fitsElsewhere(p: Task, program: Program): boolean {
    const mayFail = this.instances.mayRefuse(program.first.pages)
    return !mayFail && this.refusalElsewhere(p, program) === undefined
  }
  /**
   * Keeps back enough for the next `program` of `p`, which another Worker takes, for as long as it `isStarting`. Or answers why
   * there is too little.
   */
  keepBack(p: Task, program: Program, isStarting: () => boolean): unknown {
    return comesBack(program) ? this.instances.slots.keepBack(program, p, isStarting) : undefined
  }
  /** All Workers have one amount of memory together. With `hasLeft`, what `p` has goes when it becomes `program`. */
  private refusalElsewhere(p: Task, program: Program, hasLeft = true): unknown {
    const { budget, instances } = this
    const { first, tables } = program
    const { shared } = instances
    const back = hasLeft ? this.sharedLeavingWith(p) : NONE
    const leaves = hasLeft ? this.leavingWith(p) : 0
    if (!program.shared) return budget.refusal(newOf(program), leaves)
    const wanted = wantedBy(program)
    const why = shared.refusalFor(wanted, back)
    if (why) return why
    const missing = shared.missingFor(wanted, back)
    // A memory that grows counts as large as it is then, see `SharedImages.grow`.
    const largest = missing === 0 ? tables : Math.max(first.pages, tables)
    return budget.refusal(missing + tables, leaves, largest)
  }
  /**
   * Whether all programs together have too much for `program` as long as `p` has its memory. Another Worker may ask for some
   * between two looks. So one that leaves nothing, or has no instance yet, is never in the way, whatever they say.
   */
  private fitsOnlyAfter(p: Task, program: Program): boolean {
    const isInTheWay =
      this.leavingWith(p) > 0 && this.refusalElsewhere(p, program, false) !== undefined
    return isInTheWay && this.refusalElsewhere(p, program) === undefined
  }
  /**
   * How many pages go when `p` becomes another program. A shared memory stays for others, and a borrowed one for its parent, which
   * needs no longer what is kept for it.
   */
  private leavingWith(p: Task): number {
    const { image } = p
    if (!image) return 0
    const isItsOwn = image.number === NONE && image.lenders.length === 0
    return isItsOwn ? weightOf(image) : this.instances.shared.keptIn(this.sharedLeavingWith(p))
  }
  /** The shared memory that others can have then: its own, or the one that is kept for its parent. */
  private sharedLeavingWith({ image }: Task): number {
    const lender = image?.lenders.at(-1)
    return lender ? this.kernel.keptFor(lender.proc.slot) : (image?.number ?? NONE)
  }
  /**
   * `p` becomes `program`, and nothing is reserved. When that fits only once the memory of `p` has gone, this Worker doesn't
   * keep it for later: whoever starts the program would have to ask for it, and somebody else could be faster.
   */
  makeWay(p: Task, program: Program): void {
    const { image } = p
    const isItsOwn = image?.number === NONE && image.lenders.length === 0
    if (isItsOwn && this.fitsOnlyAfter(p, program)) image.spoiled = true
  }

  // Fork

  /**
   * 0 when `p` can fork, `BLOCK`, or why it can't. Its child goes on in `image`, and the memory of `p` is saved meanwhile. One
   * that `isApart` gets a memory of its own at once, so that is reserved here.
   */
  toFork(p: Task, image: Image, isApart: boolean): number {
    const { program, number } = image
    const pages = pagesOf(image)
    // A process has one shared memory, so the child has to be there before it can get its own. When the engine may have none,
    // only an instance that is there tells whether the parent can go on.
    const reserves = number === NONE && (isApart || this.instances.mayRefuse(pages))
    const attempt = this.noted(() => {
      if (number !== NONE) return this.keepForFork(p, image, isApart)
      if (reserves) return this.reserveForFork(p, image, isApart)
      return this.budget.refusal(pages + program.tables)
    })
    return this.answered(program, this.budget.room(p, p, attempt))
  }
  /**
   * Keeps a second memory for `image`, which is on a shared one. As soon as the child waits, its parent needs that, and nobody can tell
   * it then that there is none. One that `isApart` gets it at once. The parent is saved until it goes on, unless its child `isApart`.
   */
  private keepForFork(p: Task, image: Image, isApart: boolean): unknown {
    const pages = pagesOf(image)
    const why = this.instances.shared.keep(p.slot, wantedBy(image.program, pages))
    if (why || isApart) return why
    return this.unlessNotSaved(p, pages)
  }
  /** Whether that is still enough for what is `saved` of the parent. It may have grown since it asked, to save a deep stack. */
  isKeptFor({ proc, pages, shared }: Snapshot, { program, number }: Image): boolean {
    // After a `vfork` the parent waits until it has its memory again.
    if (number === NONE || shared) return true
    return this.instances.shared.keep(proc.slot, wantedBy(program, pages)) === undefined
  }
  /** The memory of `from` goes to `to`: to its child, or to the parent that has lent it. */
  passMemory(from: Task, to: Task): void {
    this.kernel.changes.passMemory(from.home, to.home)
  }
  /** `from` has ended while it waited for its child, and `to` waits behind it. */
  inherit(from: Task, to: Task): void {
    this.passMemory(from, to)
    this.kernel.changes.passKept(from.home, to.home)
  }
  /** Whether `send` brings the child `to` to another Worker. It needs the second memory then, and not its parent `from`. */
  sends(from: Task, to: Task, send: () => boolean): boolean {
    this.kernel.changes.passKept(from.home, to.home)
    if (send()) return true
    this.kernel.changes.passKept(to.home, from.home)
    return false
  }
  /**
   * The parent gets the one in which it goes on when its child stays, while it can still be told that there is none. It is saved
   * until then, and needs room for that too.
   */
  private reserveForFork(p: Task, image: Image, isApart: boolean): unknown {
    const pages = pagesOf(image)
    const why = this.reserve(p, image.program, pages)
    return why !== undefined || isApart ? why : this.unlessNotSaved(p, pages)
  }
  /** What `p` has reserved for its fork goes back when there is no room for what is saved of it. */
  private unlessNotSaved(p: Task, pages: number): unknown {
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
    return this.answered(program, this.budget.room(p, at, attempt, true))
  }
  /** One for a child whose `parent` can still hear that there is none, after it has waited for room. */
  toCopy(parent: Task, child: Task, program: Program, pages: number): Image | undefined {
    this.kernel.changes.passKept(parent.home, child.home)
    const attempt = this.noted(() => this.reserve(child, program, pages))
    this.answered(program, attempt() === undefined ? 0 : -ENOMEM)
    return this.take(child, program)
  }
}
