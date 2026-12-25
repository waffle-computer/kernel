/**
 * The instances in which programs run: makes them, keeps those of programs that have ended, and finds room for new ones. Who
 * runs in one, and who gets it back, is the business of `host.ts`.
 */
import { BLOCK } from "../../abi/calls.ts"
import { ENOEXEC, ENOMEM } from "../../abi/wire.ts"
import { Errno, type Kernel, type Task } from "../../core.ts"
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"
import { MemoryBudget, NoRoom, ROOM_TRIES, ROOM_WAIT_MS } from "./memory-budget.ts"
import type { Counters, HostOptions } from "../options.ts"
import {
  fillMemory,
  type Grow,
  type Image,
  PAGE,
  type Program,
  type SharedMemory,
} from "../program.ts"
import { MOST_PAGES, SharedImages } from "../shared-images.ts"
import { Slots } from "./slots.ts"

/** Makes an instance, in `memory` when there is one already. `given` is as for `instantiate`. */
type Begin = (program: Program, given: SharedMemory | Grow, memory?: WebAssembly.Memory) => Image

export class Instances {
  readonly budget: MemoryBudget
  readonly slots: Slots
  readonly shared: SharedImages
  /** The errno for the last program that got none, or `BLOCK` when it has to wait for room. */
  whyNone = ENOMEM
  /** What every later run of its program must find. This one has not run yet. A test refuses it. */
  firstBytes = ({ program: { first }, place: { guest } }: Image): Uint8Array =>
    guest.bytes.slice(first.from, first.from + first.length)
  /** Instances that nobody runs, to compare others with. */
  private readonly references = new Map<Program, Image>()

  constructor(
    private readonly kernel: Kernel,
    private readonly options: HostOptions,
    private readonly counters: Pick<Counters, "starved">,
    private readonly begin: Begin,
  ) {
    const { memory, checked, kept, mostPages = MOST_PAGES } = options
    this.budget = new MemoryBudget(
      kernel,
      () => this.shared.held,
      () => this.giveUpKept(false),
      memory,
      checked,
    )
    this.slots = new Slots(
      this.budget,
      kept,
      checked ? (program) => this.untouched(program) : undefined,
      () => this.shared.makeRoom(),
    )
    this.shared = new SharedImages(kernel, mostPages, this.budget, (known) =>
      options.shareMemory?.(known),
    )
    kernel.onStarving = (isExhausted) => this.slots.makeRoom(isExhausted)
  }

  /**
   * One for `program` in process `p` with room for `pages`, or undefined when there is none. This Worker stops while others
   * make room for it, unless `mayWait` says that `p` can wait for that by itself.
   */
  get(program: Program, p: Task, pages = 0, mayWait = false): Image | undefined {
    this.whyNone = ENOMEM
    program.runs++
    for (let tries = 0; ; tries++) {
      try {
        if (program.shared) return this.firstOnShared(program, p, pages)
        return this.own(program, pages)
      } catch (error) {
        // It has asked for them, and tries again after each round.
        this.slots.dropEmpty()
        const isOverBudget = error instanceof NoRoom
        const mayHelp = isOverBudget ? !error.isForGood : isFailedAllocation(error)
        if (mayWait && isOverBudget && mayHelp) {
          // This run is still to come.
          program.runs--
          this.whyNone = BLOCK
          return undefined
        }
        if (mayHelp && tries < ROOM_TRIES && this.makeRoom(isOverBudget)) continue
        this.options.diagnostic?.(`no instance of ${program.name}: ${String(error)}\n`)
        this.whyNone = reasonOf(error)
        return undefined
      }
    }
  }
  /** One for another thread, or for a process whose shared memory has everything already. */
  onShared(program: Program, memory: SharedMemory): Image {
    const kept = this.shared.take(program, memory.number)
    if (kept) return kept
    return this.shared.make(program, memory, () => this.begin(program, memory, memory.memory))
  }
  /** One that no slot knows. For measurements. */
  untracked(program: Program): Image {
    return this.make(program)
  }

  private make(program: Program, memory?: WebAssembly.Memory): Image {
    return this.begin(program, (image, missing) => this.budget.grow(image, missing), memory)
  }
  private untouched(program: Program): Image {
    let image = this.references.get(program)
    if (!image) this.references.set(program, (image = this.make(program)))
    return image
  }
  private own(program: Program, pages: number): Image {
    const image = this.slots.take(program) ?? this.made(program)
    try {
      this.budget.fit(image, pages)
      return image
    } catch (error) {
      // Kept, it would count, and be given up in each round as if that had helped.
      image.spoiled = true
      this.slots.give(image)
      throw error
    }
  }
  private made(program: Program): Image {
    const { first } = program
    // Nobody has measured yet whether this is faster with the core in TypeScript too.
    const memory = this.kernel.core && this.slots.takeMemory(program)
    const make = (): Image => {
      const image = this.make(program, memory)
      if (first.bytes.length < first.length)
        program.first = { ...first, bytes: this.firstBytes(image) }
      return image
    }
    const image = memory
      ? this.budget.madeIn(memory, program, make)
      : this.budget.made(program, make)
    this.slots.counts.made++
    if (memory) this.slots.begun(image)
    return image
  }
  /** The first instance of a process on a shared memory. With `pages` the caller puts a program into it. */
  private firstOnShared(program: Program, p: Task, pages: number): Image {
    const memory = this.shared.memoryFor(program, p.home)
    const size = Math.max(pages, program.first.pages)
    // The program may say how large its memory is at least, and the engine compares.
    const had = Math.min(this.shared.grow(memory.memory, size), size)
    const image = this.onShared(program, memory)
    const before = memory.size.value
    image.exports.__waffle_clear(0, before * PAGE)
    // The program before may have written behind its own end. The rest of that is cleared when this one grows to there.
    image.exports.__waffle_clear(before * PAGE, had * PAGE)
    memory.size.value = size
    if (program.first.length > 0) {
      // The bytes that came with the instance are gone now as well. Another one brings them again.
      this.shared.drop(image)
      return this.onShared(program, memory)
    }
    if (pages === 0) fillMemory(image, p)
    return image
  }

  /** Give up what nobody uses here. `isExhausted` when the engine had no memory. */
  private giveUpKept(isExhausted: boolean): void {
    this.counters.starved++
    this.slots.makeRoom(isExhausted)
  }
  /**
   * The same, and stop this Worker for a moment until the others have done so too. Answers whether there may be room now. An
   * engine can still collect garbage, but the budget has nothing more unless somebody has given something up.
   */
  private makeRoom(isOverBudget: boolean): boolean {
    const { kernel } = this
    const held = kernel.memoryHeld()
    this.giveUpKept(!isOverBudget)
    kernel.starve(!isOverBudget)
    kernel.nap(ROOM_WAIT_MS)
    return !isOverBudget || kernel.memoryHeld() < held
  }
}

/** Why the browser doesn't take a program. A download that failed is a `TypeError`, and an import that nobody has a `LinkError`. */
export function reasonOf(error: unknown): number {
  const { CompileError, LinkError } = WebAssembly
  if (error instanceof CompileError || error instanceof LinkError) return ENOEXEC
  return error instanceof TypeError ? Errno.IO : ENOMEM
}
