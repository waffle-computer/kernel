/**
 * What all programs of a page may have together. Without a limit, one program can use up the tab, and everybody ends with
 * it. Each Worker counts its own in the tables, so the count is right when a Worker lives longer than its programs, and
 * also when it is ended. A dropped instance counts no more, though the browser frees its memory only when it collects.
 */
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { ENOMEM } from "../abi/wire.ts"
import { type Kernel, NONE, type Task } from "../core.ts"
import { startErrno } from "./fork-errno.ts"
import { dropLarge, type Image, PAGE, pagesOf, type Program, sizeOf } from "./program.ts"
import { grow } from "./shared-images.ts"

/** In pages of 64 KiB. */
export interface MemoryLimits {
  readonly pages: number
  /** What only small programs get, so that a shell and its commands still work when a large one has taken the rest. */
  readonly spare: number
  /** The most that a small program has. */
  readonly small: number
}
/** 8 GiB, and 256 MiB of it for programs of up to 16 MiB. */
export const MEMORY: MemoryLimits = { pages: 1 << 17, spare: 1 << 12, small: 1 << 8 }

/** How often somebody asks again for memory after everybody has made room. */
export const ROOM_TRIES = 8

/** Memory that counts although no program has it. */
export interface Held {
  /** It is not needed any more. Only the first call does something. */
  back(): void
}

export class MemoryBudget {
  /**
   * `makeRoom` gives up what this Worker and the others only keep. With `checked` it throws when a Worker has given back more
   * than it had.
   */
  constructor(
    private readonly kernel: Kernel,
    private readonly makeRoom: () => void,
    private readonly limits: MemoryLimits = MEMORY,
    private readonly checked = false,
  ) {}

  /** `make` an instance that begins with `pages`. Throws a `RangeError` when there are none left, like an engine. */
  made(pages: number, make: () => Image): Image {
    if (!this.reserve(pages, this.mostFor(pages)))
      throw new RangeError("the programs of this page have no memory left")
    return this.counted(pages, make)
  }
  /** The same in a `memory` that another program has left. It is counted already. */
  madeIn(memory: WebAssembly.Memory, pages: number, make: () => Image): Image {
    const has = memory.buffer.byteLength / PAGE
    const missing = Math.max(0, pages - has)
    const isRoom = this.reserve(missing, this.mostFor(pages))
    return this.counted(isRoom ? has + missing : has, () => {
      if (!isRoom) throw new RangeError("the programs of this page have no memory left")
      memory.grow(missing)
      return make()
    })
  }
  private counted(pages: number, make: () => Image): Image {
    try {
      const image = make()
      const has = sizeOf(image)
      // What it has is given back when it goes. If that were more than was counted, the others could have too much.
      if (has !== pages)
        throw new WebAssembly.CompileError(`a memory of ${has} pages that says it has ${pages}`)
      return image
    } catch (error) {
      this.count(-pages)
      throw error
    }
  }
  /** Count `bytes` that are needed before a program runs. Undefined when there is no room. */
  hold(bytes: number): Held | undefined {
    // What is smaller than a page doesn't count, so that a script can start when others have taken everything.
    let pages = Math.floor(bytes / PAGE)
    if (pages > 0 && !this.reserveOrMakeRoom(pages)) return undefined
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
  /**
   * Make a memory at least `missing` pages larger, for its program. It gets half as much again as it has grown since it
   * began, because WebKit copies every memory after the eighth at each step. A program that grows by one step at a time
   * would otherwise wait for the square of its size.
   */
  grow(image: Image, missing: number): boolean {
    const ahead = (sizeOf(image) + missing - image.program.first.pages) >> 1
    return this.add(image, missing + ahead) || this.add(image, missing)
  }
  /** Make it `pages` large, for a saved program that comes in. That was let in before, so it may have everything. */
  fit(image: Image, pages: number): boolean {
    const missing = pages - sizeOf(image)
    return missing <= 0 || this.add(image, missing, this.limits.pages)
  }
  /** What all programs may have together when one of them gets this large. */
  private mostFor(pages: number): number {
    const { pages: all, spare, small } = this.limits
    return pages > small ? all - spare : all
  }
  private add(image: Image, pages: number, most = this.mostFor(sizeOf(image) + pages)): boolean {
    if (!this.reserve(pages, most)) return false
    try {
      image.memory.grow(pages)
      return true
    } catch {
      this.count(-pages)
      return false
    }
  }
  /** Whether there is room for so many `pages`, once `leaving` others have gone. */
  hasRoom(pages: number, leaving = 0): boolean {
    const has = (): boolean => this.kernel.memoryHeld() - leaving + pages <= this.mostFor(pages)
    return has() || (dropLarge() && has())
  }
  /** Like the start of an instance, which gets a `RangeError` and does the same. */
  private reserveOrMakeRoom(pages: number): boolean {
    const most = this.mostFor(pages)
    if (pages > most) return false
    for (let tries = 0; !this.reserve(pages, most); tries++) {
      if (tries === ROOM_TRIES) return false
      this.makeRoom()
    }
    return true
  }
  /** What this Worker only keeps for its next fork goes first. */
  private reserve(pages: number, most: number): boolean {
    return (
      this.kernel.reserveMemory(pages, most) ||
      (dropLarge() && this.kernel.reserveMemory(pages, most))
    )
  }
}

/** How long to wait for other Workers to give up memories when there is no room. */
const WAIT_MS = 25
/** For so long after somebody got no memory, a fork first takes what its parent may need, and nothing goes to another Worker. */
const SCARCE_MS = 10_000

/** What `Room` needs of its Worker. */
export interface Supply {
  /** An instance for `program` in process `p` with room for `pages`. Throws when the engine has none. */
  readonly make: (program: Program, p: Task, pages: number) => Image
  /** Nobody runs in it. */
  readonly giveBack: (image: Image) => void
  /** Gives up what this Worker only keeps for later. */
  readonly clear: () => void
  readonly diagnostic: ((text: string) => void) | undefined
}
/** What somebody wants of a new instance. */
interface Wants {
  /** For so many it must have room. */
  readonly pages: number
  readonly mostTries?: number
  /** So many go before it is needed. When it fits only then, nobody waits for more room. */
  readonly leaving?: number
}
/**
 * Finds instances, and reserves them for processes that still have another one. So a call that starts a program or forks
 * can say that there is no memory while whoever has made it is there to hear it.
 */
export class Room {
  /** Why the last program got no instance, as an errno. */
  why = ENOMEM
  private scarceUntil = 0
  private readonly reserved = new Map<Task, Image>()
  constructor(
    private readonly kernel: Kernel,
    private readonly budget: MemoryBudget,
    private readonly supply: Supply,
  ) {}

  /** Whether a Worker of this page got no memory just now. */
  get isScarce(): boolean {
    return performance.now() < this.scarceUntil
  }
  set isScarce(is: boolean) {
    this.scarceUntil = is ? performance.now() + SCARCE_MS : 0
  }
  /** The one that `p` has reserved, or another. Undefined when there is none. */
  instance(program: Program, p: Task, pages = 0, mostTries = ROOM_TRIES): Image | undefined {
    const image = this.reserved.get(p)
    if (image?.program !== program || !this.budget.fit(image, pages))
      return this.newInstance(program, p, { pages, mostTries })
    this.reserved.delete(p)
    return image
  }
  private newInstance(program: Program, p: Task, wants: Wants): Image | undefined {
    const { pages, mostTries = ROOM_TRIES, leaving = 0 } = wants
    program.runs++
    for (let tries = 0; ; tries++) {
      try {
        return this.supply.make(program, p, pages)
      } catch (error) {
        if (this.fitsOnlyAfter(program, leaving)) {
          // That run is still to come.
          program.runs--
          return undefined
        }
        if (isFailedAllocation(error) && tries < mostTries) {
          this.makeRoom()
          continue
        }
        if (mostTries > 0) this.supply.diagnostic?.(`no instance of ${program.name}: ${error}\n`)
        this.why = startErrno(error)
        if (this.why === ENOMEM) this.isScarce = true
        return undefined
      }
    }
  }
  /** Whether all programs together have too much for `program` now, but not once `leaving` pages have gone. */
  private fitsOnlyAfter({ first: { pages } }: Program, leaving: number): boolean {
    const { budget } = this
    return leaving > 0 && !budget.hasRoom(pages) && budget.hasRoom(pages, leaving)
  }
  /** What goes when `p` becomes another program, in pages. Shared memories don't count, and a borrowed one stays. */
  leavingWith({ image }: Task): number {
    const isItsOwn = image !== undefined && image.number === NONE && image.lenders.length === 0
    return isItsOwn ? sizeOf(image) : 0
  }
  /**
   * `p` becomes `program` in another Worker. When that fits only once the memory of `p` has gone, this Worker doesn't keep
   * it for later: the other one would have to ask for it, and this one may be busy then.
   */
  makeWay(p: Task, program: Program): void {
    if (this.fitsOnlyAfter(program, this.leavingWith(p))) p.image!.spoiled = true
  }
  /** Gives up what nobody uses, and waits a moment for the other Workers to do the same. */
  makeRoom(): void {
    this.supply.clear()
    this.kernel.starve(WAIT_MS)
  }
  /** Whether it `fits`, if need be once all Workers have given up what they can. */
  finds(fits: () => boolean): boolean {
    for (let tries = 0; tries < ROOM_TRIES; tries++) {
      if (fits()) return true
      this.makeRoom()
    }
    return fits()
  }

  /**
   * Reserves an instance for the next `program` of `p`. 0, or why there is none. When only one of the two fits into what all
   * programs may have, nothing is reserved: the next one begins once `p` has given its memory back.
   */
  reserve(p: Task, program: Program): number {
    this.drop(p)
    const { image } = p
    const hasShared = program.shared && image !== undefined && image.number !== NONE
    if (!hasShared) return this.reserveBeside(p, program)
    const lender = image.lenders.at(-1)
    // It keeps its memory, which only has to be large enough.
    if (!lender) return this.fits(image, program) ? 0 : -ENOMEM
    // A process has only one shared memory. The one that it has borrowed goes back first.
    const { kernel } = this
    kernel.passMemory(p.home, lender.proc.home)
    if (this.reserveNew(p, program, { pages: 0 })) return 0
    kernel.releaseMemory(p.slot)
    kernel.passMemory(lender.proc.home, p.home)
    return -this.why
  }
  /**
   * Whether the memory of `p` can be saved while its child has `image`. When memory is scarce, `p` also gets an instance to
   * go on in. One with a shared memory can't have that before it has lent the first.
   */
  toFork(p: Task, image: Image): boolean {
    const pages = pagesOf(image)
    if (!this.budget.hasRoom(pages)) return false
    if (!this.isScarce || image.number !== NONE || this.reserved.has(p)) return true
    if (!this.reserveNew(p, image.program, { pages })) return false
    if (this.budget.hasRoom(pages)) return true
    this.drop(p)
    return false
  }
  private reserveBeside(p: Task, program: Program): number {
    const leaving = this.leavingWith(p)
    if (this.reserveNew(p, program, { pages: 0, leaving })) return 0
    return this.fitsOnlyAfter(program, leaving) ? 0 : -this.why
  }
  private reserveNew(p: Task, program: Program, wants: Wants): boolean {
    const image = this.newInstance(program, p, wants)
    if (image) this.reserved.set(p, image)
    return image !== undefined
  }
  private fits({ memory }: Image, { first }: Program): boolean {
    try {
      grow(memory, first.pages)
      return true
    } catch {
      return false
    }
  }
  reservedBy(p: Task): Image | undefined {
    return this.reserved.get(p)
  }
  /** `p` needs it no more. */
  drop(p: Task): void {
    const image = this.reserved.get(p)
    if (!image) return
    this.reserved.delete(p)
    this.supply.giveBack(image)
  }
}
