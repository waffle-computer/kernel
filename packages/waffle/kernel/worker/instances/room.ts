/**
 * Reserves instances for processes that still have another one. So a call that starts a program or forks can say that there is no
 * memory while whoever has made it is there to hear it. How long somebody waits for some is for `MemoryBudget`.
 */
import { PROGRAM_MAX_MEMORY_PAGES } from "../../../memory/shared-memory-limits.ts"
import { BLOCK } from "../../abi/calls.ts"
import { ENOMEM } from "../../abi/wire.ts"
import { type Kernel, NONE, type Task } from "../../core.ts"
import { type Image, pagesOf, type Program, sizeOf, type Snapshot, weightOf } from "../program.ts"
import { NOTHING, suits } from "../shared-images.ts"
import type { Instances } from "./instances.ts"
import type { Attempt, MemoryBudget, Waiting } from "./memory-budget.ts"
import { Promises } from "./promises.ts"
import type { NoRoom } from "./refusal.ts"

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
  private readonly promises: Promises

  constructor(
    private readonly kernel: Kernel,
    private readonly instances: Instances,
    private readonly diagnostic: ((text: string) => void) | undefined,
  ) {
    this.budget = instances.budget
    this.promises = new Promises(kernel, instances.shared, instances.budget)
  }

  /** Whether there is room for the next program of `p` when nobody knows yet how large it is. Hardly any begins with more. */
  isAmpleFor(p: Task): boolean {
    const many = PROGRAM_MAX_MEMORY_PAGES
    const { instances, budget } = this
    const leaving = this.promises.leaving(p)
    if (instances.mayRefuse(many) || budget.refusal(many, leaving.counted)) return false
    return instances.shared.isAmpleAfter(leaving)
  }

  // Instances

  /**
   * The one that `p` has reserved for `program`. With `pages` a saved program goes on in it, and one that is smaller is of no
   * use: a program may grow after it has asked for the room of a fork, and does so itself to save a deep stack.
   */
  take(p: Task, program: Program, pages = 0): Image | undefined {
    if (!this.hasFor(p, program, pages)) {
      this.drop(p)
      return undefined
    }
    const image = this.reserved.get(p)
    this.reserved.delete(p)
    return image
  }
  private hasFor(p: Task, program: Program, pages: number): boolean {
    const image = this.reserved.get(p)
    return image?.program === program && sizeOf(image) >= pages
  }
  has(p: Task): boolean {
    return this.reserved.has(p)
  }
  /** Whether `p` has reserved one on a shared memory. */
  hasShared(p: Task): boolean {
    return (this.reserved.get(p)?.number ?? NONE) !== NONE
  }
  /** `p` needs it no more, or what was promised to it. */
  drop(p: Task): void {
    this.promises.end(p)
    this.dropReserved(p)
  }
  private dropReserved(p: Task): void {
    const image = this.reserved.get(p)
    if (!image) return
    this.reserved.delete(p)
    this.instances.give(image)
    if (image.number !== NONE) this.kernel.releaseMemory(p.slot)
  }
  /** Tries to reserve an instance for `program`, see `Instances.get`. */
  private reserve(p: Task, program: Program, pages = 0): unknown {
    if (this.hasFor(p, program, pages)) return undefined
    this.dropReserved(p)
    const hadShared = this.kernel.memoryOf(p.slot) !== NONE
    try {
      const image = this.promises.use(p, () => this.instances.get(program, p, pages))
      this.reserved.set(p, image)
      return undefined
    } catch (error) {
      if (!hadShared) this.kernel.releaseMemory(p.slot)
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
    if (!image || image.number === NONE) return this.reserve(p, program)
    const lender = image.lenders.at(-1)
    if (!lender) return program.shared ? this.keepFor(p, image, program) : this.reserve(p, program)
    // A process has only one shared memory. The one that it has borrowed goes back first, and its parent needs no other one then.
    this.passMemory(p, lender.proc)
    const why = this.reserve(p, program)
    if (why === undefined) return undefined
    this.kernel.passMemory(lender.proc.home, p.home)
    this.promise(lender, image)
    return why
  }
  /** `p` keeps its shared memory, which only has to be large enough. One of the wrong kind goes back before it gets another. */
  private keepFor(p: Task, { memory, number }: Image, program: Program): unknown {
    const { shared } = this.instances
    if (!suits(shared.get(number), program)) return this.refusalElsewhere(p, program)
    try {
      shared.grow(memory, program.first.pages)
      return undefined
    } catch (error) {
      return error
    }
  }
  /** The same when another Worker starts it, which gets the instance there. */
  toBecomeElsewhere(p: Task, program: Program, caller: Task, at: Waiting): number {
    const attempt = this.noted(() => this.refusalElsewhere(p, program))
    return this.answered(program, this.budget.room(caller, at, attempt))
  }
  /** The same without waiting. Nobody could tell `p` there that the engine has none, so where that may be, the answer is no. */
  fitsElsewhere(p: Task, program: Program): boolean {
    const mayFail = this.instances.mayRefuse(program.first.pages)
    return !mayFail && this.refusalElsewhere(p, program) === undefined
  }
  /** All Workers have one amount of memory together. So many pages are `leaving` it when `p` becomes `program`. */
  private refusalElsewhere(p: Task, program: Program, leaving = this.leavingWith(p)): unknown {
    const { budget, instances } = this
    const { image } = p
    const { first, tables } = program
    const back = this.promises.leaving(p)
    const leaves = leaving + back.counted
    if (!program.shared) return budget.refusal(newOf(program), leaves)
    const { shared } = instances
    const wanted = { program, pages: first.pages, count: 1 }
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
    const isInTheWay = this.leavingWith(p) > 0 && this.refusalElsewhere(p, program, 0) !== undefined
    return isInTheWay && this.refusalElsewhere(p, program) === undefined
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
    // A process has one shared memory, so the child has to be there before it can get its own. When the engine may have none,
    // only an instance that is there tells whether the parent can go on.
    const reserves = number === NONE && (isApart || this.instances.mayRefuse(pages))
    const attempt = this.noted(() => {
      if (number !== NONE) return this.refusalToPart(image, isApart)
      if (reserves) return this.reserveForFork(p, image, isApart)
      return this.budget.refusal(pages + program.tables)
    })
    return this.answered(program, this.budget.room(p, p, attempt))
  }
  /**
   * Why `image`, which is on a shared memory, can't fork now, or can't fork beside others that take as much when `count` is larger.
   * The parent is saved until it goes on, unless its child `isApart`.
   */
  private refusalToPart(image: Image, isApart: boolean, count = 1): unknown {
    const { program } = image
    const pages = pagesOf(image)
    const wanted = { program, pages, count }
    const { shared } = this.instances
    const why = shared.refusalFor(wanted, NOTHING)
    if (why) return why
    const saved = isApart ? 0 : pages
    const missing = shared.missingFor(wanted, NOTHING)
    return this.budget.refusal(saved + missing + count * program.tables)
  }
  /** Whether `count` processes that fork from `image` can have a memory each, wherever they ask for it. */
  hasRoomFor(image: Image, count: number): boolean {
    return image.number === NONE || this.refusalToPart(image, false, count) === undefined
  }
  /**
   * The child `to` gets the shared memory of its parent, which is `saved`. False when no other one can be kept for that, and then
   * nothing has changed.
   */
  lendMemory(saved: Snapshot, to: Task, image: Image): boolean {
    if (image.number === NONE) return true
    const { home } = saved.proc
    this.kernel.passMemory(home, to.home)
    if (this.promise(saved, image) === undefined) return true
    this.kernel.passMemory(to.home, home)
    return false
  }
  /** After a `vfork` the parent waits until it has its memory again. Otherwise it needs another one as soon as its child waits. */
  private promise({ proc, pages, shared }: Snapshot, { program }: Image): NoRoom | undefined {
    return shared ? undefined : this.promises.make(proc, program, pages)
  }
  /** The memory of `from` goes to `to`, which has waited for it. */
  passMemory(from: Task, to: Task): void {
    if (this.kernel.memoryOf(from.slot) === NONE) return
    this.promises.end(to)
    this.kernel.passMemory(from.home, to.home)
  }
  /** `from` has ended while it waited for its child, and `to` waits behind it. */
  inherit(from: Task, to: Task): void {
    if (this.promises.has(from)) this.promises.hand(from, to)
    else this.passMemory(from, to)
  }
  /** Whether `send` brings the parent that is `saved` to another Worker. What is kept for it goes back first, so there has to be more. */
  sends(saved: Snapshot, image: Image, send: () => boolean): boolean {
    if (image.number === NONE) return send()
    if (!this.hasRoomFor(image, 1)) return false
    this.promises.end(saved.proc)
    if (send()) return true
    this.promise(saved, image)
    return false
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
    return this.answered(program, this.budget.room(p, at, attempt, true))
  }
  /** One for a child whose parent can still hear that there is none, after it has waited for room. */
  toCopy(child: Task, program: Program, pages: number): Image | undefined {
    const attempt = this.noted(() => this.reserve(child, program, pages))
    this.answered(program, attempt() === undefined ? 0 : -ENOMEM)
    return this.take(child, program)
  }
}
