/**
 * Finds instances, and reserves them for processes that still have another one. So a call that starts a program or forks can
 * say that there is no memory while whoever has made it is there to hear it. Who waits, and how long, is for `MemoryBudget`.
 */
import { BLOCK } from "../abi/calls.ts"
import { ENOMEM } from "../abi/wire.ts"
import { type Kernel, NONE, type Task } from "../core.ts"
import { startErrno } from "./fork-errno.ts"
import { type MemoryBudget, NoRoom, type Waiting } from "./memory-budget.ts"
import { type Image, pagesOf, type Program, sizeOf } from "./program.ts"
import { grow } from "./shared-images.ts"

/** How many pages a process of `program` begins with, or had, that count. */
const countedOf = ({ shared, first }: Program, had = first.pages): number => (shared ? 0 : had)

/** What `Room` needs of its Worker. */
export interface Supply {
  /**
   * An instance for `program` in process `p`. With `pages` it is for a saved program, which needs that much room and its
   * copies. Throws when there is none.
   */
  readonly make: (program: Program, p: Task, pages: number) => Image
  /** Nobody runs in it. */
  readonly giveBack: (image: Image) => void
  readonly diagnostic: ((text: string) => void) | undefined
}

export class Room {
  /** So many pages the engine itself has refused here, and has given nobody as many since. What all programs may have says nothing then. */
  private refused = Infinity
  /** Why the last attempt has failed, unless all programs together have too much. */
  private failure: unknown
  private readonly reserved = new Map<Task, Image>()
  constructor(
    private readonly kernel: Kernel,
    private readonly budget: MemoryBudget,
    private readonly supply: Supply,
  ) {}

  /** Whether a small program would find room, as far as anybody knows. */
  get isAmple(): boolean {
    return this.refused === Infinity && this.budget.hasRoomForSmall()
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
    this.supply.giveBack(image)
  }
  /** Tries once to reserve an instance for `program`, see `Supply.make`. 0, or why there is none. */
  private reserve(p: Task, program: Program, pages = 0): number {
    if (this.reserved.get(p)?.program === program) return 0
    this.drop(p)
    const needed = Math.max(pages, program.first.pages)
    program.runs++
    try {
      this.reserved.set(p, this.supply.make(program, p, pages))
      if (needed >= this.refused) this.refused = Infinity
      return 0
    } catch (error) {
      // That run is still to come.
      program.runs--
      if (error instanceof NoRoom) return BLOCK
      this.failure = error
      const errno = -startErrno(error)
      if (errno === -ENOMEM) this.refused = Math.min(this.refused, needed)
      return errno
    }
  }

  // Exec

  /**
   * Reserves an instance for the next `program` of `p`, for a call of `caller`. 0, `BLOCK`, or why there is none. When
   * nobody gives up anything more and only one of the two fits into what all programs may have, nothing is reserved: the next
   * one begins once `p` has given its memory back.
   */
  toBecome(p: Task, program: Program, caller: Task, at: Waiting): number {
    const attempt = (): number => this.reserveNext(p, program)
    return this.asked(program, () => {
      const errno = this.budget.roomFor(caller, at, countedOf(program), attempt)
      const isFull = errno === -ENOMEM && this.failure === undefined
      return isFull && this.fitsOnlyAfter(p, program) ? 0 : errno
    })
  }
  private reserveNext(p: Task, program: Program): number {
    const { image } = p
    if (!program.shared || !image || image.number === NONE) return this.reserve(p, program)
    const lender = image.lenders.at(-1)
    // It keeps its memory, which only has to be large enough.
    if (!lender) return this.fits(image, program) ? 0 : -ENOMEM
    // A process has only one shared memory. The one that it has borrowed goes back first.
    const { kernel } = this
    kernel.passMemory(p.home, lender.proc.home)
    const errno = this.reserve(p, program)
    if (errno === 0) return 0
    kernel.releaseMemory(p.slot)
    kernel.passMemory(lender.proc.home, p.home)
    return errno
  }
  private fits({ memory }: Image, { first }: Program): boolean {
    try {
      grow(memory, first.pages)
      return true
    } catch {
      return false
    }
  }
  /** The same when another Worker starts it, which reserves it there. */
  toBecomeElsewhere(p: Task, program: Program, caller: Task, at: Waiting): number {
    const attempt = (): number => (this.fitsElsewhere(p, program) ? 0 : BLOCK)
    return this.asked(program, () => this.budget.roomFor(caller, at, countedOf(program), attempt))
  }
  /** All Workers have one amount of memory together. Shared memories don't count. */
  fitsElsewhere(p: Task, { shared, first: { pages } }: Program): boolean {
    return shared || this.budget.hasRoom(pages, this.leavingWith(p))
  }
  /** Whether all programs together have too much for `program` as long as `p` has its memory. */
  private fitsOnlyAfter(p: Task, program: Program): boolean {
    const isInTheWay = !program.shared && !this.budget.hasRoom(program.first.pages)
    return isInTheWay && this.fitsElsewhere(p, program)
  }
  /** What goes when `p` becomes another program, in pages. Shared memories don't count, and a borrowed one stays. */
  private leavingWith({ image }: Task): number {
    const isItsOwn = image !== undefined && image.number === NONE && image.lenders.length === 0
    return isItsOwn ? sizeOf(image) : 0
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
    const pages = pagesOf(image)
    // A process has one shared memory, so the child has to be there before it can get its own.
    const reservesNow = image.number === NONE && (isApart || pages >= this.refused)
    const attempt = (): number =>
      reservesNow ? this.reserveForFork(p, image, isApart) : this.canSave(pages)
    return this.budget.roomFor(p, p, pages, attempt)
  }
  private canSave(pages: number): number {
    return this.budget.hasRoom(pages) ? 0 : BLOCK
  }
  /** After the engine has refused as much, `p` gets the one in which it goes on when its child stays, while it can still be told. */
  private reserveForFork(p: Task, image: Image, isApart: boolean): number {
    const pages = pagesOf(image)
    const errno = this.reserve(p, image.program, pages)
    if (errno !== 0 || isApart || this.budget.hasRoom(pages)) return errno
    this.drop(p)
    return BLOCK
  }
  /** One for a program that `p` goes on with, which had `pages`. Nobody can tell it any more that there is none. */
  toGoOn(p: Task, program: Program, at: Waiting, pages?: number): number {
    const attempt = (): number => this.reserve(p, program, pages)
    const needed = countedOf(program, pages)
    return this.asked(program, () => this.budget.roomToGoOn(p, at, needed, attempt))
  }
  /** The same for a child whose parent can still hear that there is none. So nobody waits. */
  toCopy(child: Task, program: Program, pages: number): number {
    return this.asked(program, () => {
      const errno = this.reserve(child, program, pages)
      return errno === BLOCK ? -ENOMEM : errno
    })
  }
  private asked({ name }: Program, ask: () => number): number {
    this.failure = undefined
    const errno = ask()
    if (errno === 0 || errno === BLOCK) return errno
    this.supply.diagnostic?.(`no instance of ${name}: ${this.failure ?? new NoRoom()}\n`)
    return errno
  }
}
