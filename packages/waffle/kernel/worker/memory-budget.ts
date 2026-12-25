/**
 * What all programs of a page may have together. Without a limit, one program can use up the tab, and everybody ends with
 * it. Each Worker counts its own in the tables, so the count is right when a Worker lives longer than its programs, and
 * also when it is ended. A dropped instance counts no more, though the browser frees its memory only when it collects.
 */
import { BLOCK } from "../abi/calls.ts"
import { ENOMEM } from "../abi/wire.ts"
import type { Kernel, Rounds, Task } from "../core.ts"
import { dropLarge, type Image, PAGE, sizeOf } from "./program.ts"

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

/** How often somebody who needs memory asks all Workers to make room, and how long each time takes. */
export const ROOM_TRIES = 8
export const ROOM_WAIT_MS = 25
/** The same for a process that ends without it, because nobody can tell it any more that there is none. That is three seconds. */
const LAST_TRIES = 30
const LAST_WAIT_MS = 100

/** Memory that counts although no program has it. */
export interface Held {
  /** It is not needed any more. Only the first call does something. */
  back(): void
}

/** Where a call that waits for room keeps what it remembers. */
export interface Waiting {
  rounds: Rounds | undefined
}

/** All programs together have as much as they may. An engine that has no memory left throws a `RangeError` of its own. */
export class NoRoom extends RangeError {
  constructor() {
    super("the programs of this page have no memory left")
  }
}

/**
 * What an attempt to get memory answers when there is none now, and there may be some later: `BLOCK` when all programs
 * together have as much as they may, and `-ENOMEM` when the engine has none left.
 */
export const isShort = (errno: number): boolean => errno === BLOCK || errno === -ENOMEM

/** What somebody wants, and how it is told. */
interface Wish {
  readonly pages: number
  /** So many may all programs have together, with these. */
  readonly most: number
  /** Takes it. 0, or why not. When that `isShort`, it is asked again. */
  readonly attempt: () => number
  /** Without it, the process ends. */
  readonly isLast: boolean
}

export class MemoryBudget {
  /** `giveUp` drops what this Worker only keeps. With `checked` it throws when a Worker has given back more than it had. */
  constructor(
    private readonly kernel: Kernel,
    private readonly giveUp: () => void,
    private readonly limits: MemoryLimits = MEMORY,
    private readonly checked = false,
  ) {}

  /** `make` an instance that begins with `pages`. */
  made(pages: number, make: () => Image): Image {
    if (!this.reserve(pages, this.mostFor(pages))) throw new NoRoom()
    return this.counted(pages, make)
  }
  /** The same in a `memory` that another program has left. It is counted already. */
  madeIn(memory: WebAssembly.Memory, pages: number, make: () => Image): Image {
    const has = memory.buffer.byteLength / PAGE
    const missing = Math.max(0, pages - has)
    const isRoom = this.reserve(missing, this.mostFor(pages))
    return this.counted(isRoom ? has + missing : has, () => {
      if (!isRoom) throw new NoRoom()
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
  /** Count `bytes` that are needed before a program runs, for a call of `p`. A number when there is no room, see `room`. */
  hold(p: Task, at: Waiting, bytes: number): Held | number {
    // What is smaller than a page doesn't count, so that a script can start when others have taken everything.
    let pages = Math.floor(bytes / PAGE)
    const most = this.mostFor(pages)
    const attempt = (): number => (this.reserve(pages, most) ? 0 : BLOCK)
    const errno = pages === 0 ? 0 : this.room(p, at, { pages, most, attempt, isLast: false })
    if (errno !== 0) return errno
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
  fit(image: Image, pages: number): void {
    const missing = pages - sizeOf(image)
    if (missing <= 0) return
    if (!this.reserve(missing, this.limits.pages)) throw new NoRoom()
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
  private add(image: Image, pages: number): boolean {
    if (!this.reserve(pages, this.mostFor(sizeOf(image) + pages))) return false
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
  /**
   * 0 once `attempt` has got `pages`, for a call of `p` that can still say that there is no room. `BLOCK` while the other Workers
   * give up what they only keep, and `-ENOMEM` as soon as that doesn't help.
   */
  roomFor(p: Task, at: Waiting, pages: number, attempt: () => number): number {
    return this.room(p, at, { pages, most: this.mostFor(pages), attempt, isLast: false })
  }
  /** The same for a process that was let in before, or whose program is gone. It would end, so it also waits for others to end. */
  roomToGoOn(p: Task, at: Waiting, pages: number, attempt: () => number): number {
    return this.room(p, at, { pages, most: this.limits.pages, attempt, isLast: true })
  }
  /** The same for one that can't wait here. This Worker stops until it is certain. */
  roomNow(p: Task, pages: number, attempt: () => number): number {
    const at: Waiting = { rounds: undefined }
    const { pages: most } = this.limits
    let errno = BLOCK
    while (errno === BLOCK) {
      errno = this.room(p, at, { pages, most, attempt, isLast: false })
      if (errno === BLOCK) this.kernel.nap(ROOM_WAIT_MS)
    }
    p.needsRoom = false
    p.deadline = Infinity
    return errno
  }
  /** Whoever has to wait makes the call again, until the others have nothing left to give. */
  private room(p: Task, at: Waiting, { pages, most, attempt, isLast }: Wish): number {
    const { kernel } = this
    const { rounds } = at
    at.rounds = undefined
    if (pages > most) return -ENOMEM
    const before = attempt()
    if (!isShort(before)) return before
    if (rounds && performance.now() < rounds.until) return this.waitFor(p, at, rounds)
    if (rounds && (rounds.left === 0 || kernel.memoryHeld() >= rounds.held)) return -ENOMEM
    this.giveUp()
    const errno = attempt()
    if (!isShort(errno)) return errno
    kernel.starve()
    const left = (rounds?.left ?? (isLast ? LAST_TRIES : ROOM_TRIES)) - 1
    const until = performance.now() + (isLast ? LAST_WAIT_MS : ROOM_WAIT_MS)
    // The engine may have collected something that didn't count any more, and whoever would end waits in any case.
    const isCounted = errno === BLOCK && !isLast
    return this.waitFor(p, at, { held: isCounted ? kernel.memoryHeld() : Infinity, until, left })
  }
  private waitFor(p: Task, at: Waiting, rounds: Rounds): number {
    at.rounds = rounds
    p.needsRoom = true
    p.deadline = rounds.until
    return this.kernel.blockUntil(p.slot)
  }
  /** What this Worker only keeps for its next fork goes first. */
  private reserve(pages: number, most: number): boolean {
    return (
      this.kernel.reserveMemory(pages, most) ||
      (dropLarge() && this.kernel.reserveMemory(pages, most))
    )
  }
}
