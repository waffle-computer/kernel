/**
 * The instances in which programs run: makes them, and keeps those of programs that have ended. Who gets one, and who waits for
 * that, is for `room.ts`. Who runs in one, and who gets it back, is the business of `host.ts`.
 */
import type { WorkerKernel as Kernel } from "../task/binding.ts"
import { NONE } from "../../tables/layout.ts"
import type { Task } from "../task/task.ts"
import { MemoryBudget } from "./memory-budget.ts"
import { isExhausted } from "./refusal.ts"
import type { Counters, HostOptions } from "../options.ts"
import {
  fillMemory,
  type Grow,
  type Image,
  makeForkable,
  PAGE,
  type Program,
  type SharedMemory,
} from "../program.ts"
import { SharedImages } from "../shared-images.ts"
import { Slots } from "./slots.ts"

/** Makes an instance, in `memory` when there is one already. `given` is as for `instantiate`. */
type Begin = (program: Program, given: SharedMemory | Grow, memory?: WebAssembly.Memory) => Image

/**
 * An engine that had no memory may have none again soon after it has given some: a program had perhaps just left that, and whoever
 * asks first gets the next. After so long without a refusal it counts as one that has memory.
 */
const CALM_MS = 60_000

/** How many pages a memory for `program` has at least. A saved one had `pages`. */
const neededFor = ({ first }: Program, pages: number): number => Math.max(pages, first.pages)

export class Instances {
  readonly budget: MemoryBudget
  readonly slots: Slots
  readonly shared: SharedImages
  /** The engine may have no memory for so many pages or more, because it had none before. The budget says nothing about that. */
  private refused = Infinity
  private refusedAt = 0
  /** What every later run of its program must find. This one has not run yet. A test refuses it. */
  firstBytes = ({ program: { first }, place: { guest } }: Image): Uint8Array =>
    guest.bytes.slice(first.from, first.from + first.length)
  /** A comparison instance lives only as long as the program it checks. */
  private readonly references = new WeakMap<Program, Image>()

  constructor(
    private readonly kernel: Kernel,
    private readonly options: HostOptions,
    private readonly counters: Pick<Counters, "starved">,
    private readonly begin: Begin,
    private readonly suspends: () => boolean,
  ) {
    const { memory, checked, kept } = options
    this.budget = new MemoryBudget(
      kernel,
      (isExhausted) => {
        this.counters.starved++
        this.slots.makeRoom(isExhausted)
      },
      memory,
      checked,
    )
    this.slots = new Slots(
      this.budget,
      kept,
      checked ? (program) => this.untouched(program) : undefined,
      () => this.shared.makeRoom(),
    )
    this.shared = new SharedImages(kernel, this.budget, options)
    kernel.onStarving = (isExhausted) => {
      if (isExhausted) this.hasRefused()
      this.slots.makeRoom(isExhausted)
    }
  }

  /** Whether the engine may have no memory for `pages`, by what this Worker and all others have found. */
  mayRefuse(pages: number): boolean {
    this.kernel.helpStarving()
    return pages >= this.refused
  }
  /** The engine had no memory for so many pages. Without a number it doesn't say how many, so it may refuse any. */
  hasRefused(pages = 1): void {
    this.refused = Math.min(this.refused, pages)
    this.refusedAt = performance.now()
  }

  /**
   * One for `program` in process `p`. With `pages` it is for a saved program, which needs that much room and its copies. Throws
   * when there is none now.
   */
  get(program: Program, p: Task, pages = 0): Image {
    program.runs++
    try {
      if (program.shared) return this.firstOnShared(program, p, pages)
      const image = this.own(program, p, pages)
      this.slots.runs(image)
      return image
    } catch (error) {
      // That run is still to come.
      program.runs--
      // It has asked for them, and comes back after each round of those that give up something.
      this.slots.dropEmpty()
      if (isExhausted(error)) this.hasRefused(neededFor(program, pages))
      throw error
    }
  }
  /** Nobody runs in it any more, or waits for it. */
  give(image: Image): void {
    const kept = image.number === NONE ? this.slots : this.shared
    kept.give(image)
  }
  /** One for a saved process whose shared memory has everything already. */
  goingOn(program: Program, memory: SharedMemory): Image {
    return this.forSaved(this.onShared(program, memory), memory.size.value)
  }
  /** One for another thread, or with `isKept` the one for which that memory is kept. */
  onShared(program: Program, memory: SharedMemory, isKept = false): Image {
    const make = (): Image => this.begin(program, memory, memory.memory)
    return this.shared.acquire(program, memory, isKept, make, this.suspends())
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
  private own(program: Program, p: Task, pages: number): Image {
    const kept = this.slots.take(program, p)
    if (kept) return this.forSaved(kept, pages)
    const asked = this.askEngine(program, pages)
    if (asked) return asked
    return this.newFor(program, pages, this.slots.takeMemory(program, p))
  }
  private newFor(program: Program, pages: number, memory?: WebAssembly.Memory): Image {
    if (pages > 0) this.checkRoomFor(program, pages, memory)
    return this.forSaved(this.made(program, memory), pages)
  }
  /**
   * Once the engine has refused nothing for a while, the next instance that is as large as what it refused gets a new memory, also
   * when one is here already: only that tells whether the engine has some again. Undefined when it is too early to ask or the
   * answer was no, and then what is here may still do.
   */
  private askEngine(program: Program, pages: number): Image | undefined {
    const { calmMs = CALM_MS } = this.options
    const needed = neededFor(program, pages)
    if (needed < this.refused || performance.now() - this.refusedAt < calmMs) return undefined
    try {
      const image = this.newFor(program, pages)
      this.refused = needed + 1
      return image
    } catch (error) {
      if (isExhausted(error)) this.hasRefused(needed)
      return undefined
    }
  }
  /**
   * Throws when a saved program can't go on in a new instance. That would be made for nothing, and WebKit may collect garbage for
   * each. `memory` counts already, and goes then.
   */
  private checkRoomFor(program: Program, pages: number, memory?: WebAssembly.Memory): void {
    const has = memory ? memory.buffer.byteLength / PAGE : 0
    const why = this.budget.refusalToFit(neededFor(program, pages) + program.tables, has)
    if (!why) return
    if (memory) this.budget.gone(has)
    throw why
  }
  /** With `pages` a saved program goes on in `image`. It needs all its memory, and its copies. */
  private forSaved(image: Image, pages: number): Image {
    if (pages === 0) return image
    try {
      if (image.number === NONE) this.budget.fit(image, pages)
      makeForkable(image)
      return image
    } catch (error) {
      // Kept, it would count, and be given up in each round as if that had helped.
      image.spoiled = true
      this.give(image)
      throw error
    }
  }
  /** Gives one that is reserved the copies that it lacks. When the engine has no room for them, it is of no use and can't be kept. */
  getsCopies(image: Image): boolean {
    try {
      makeForkable(image)
      return true
    } catch {
      image.spoiled = true
      return false
    }
  }
  /** A new one, in the `memory` that another program has left or in one of its own. */
  private made(program: Program, memory: WebAssembly.Memory | undefined): Image {
    const { first } = program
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
  /** Clears the shared memory of `image`. The program before had `pages` in it, and the memory has `had` for this one. */
  private clear({ exports }: Image, pages: number, had: number): void {
    exports.__waffle_clear(0, pages * PAGE)
    // The program before may have written behind its own end. The rest of that is cleared when this one grows to there.
    exports.__waffle_clear(pages * PAGE, had * PAGE)
  }
  /** The first instance of a process on a shared memory. With `pages` the caller puts a program into it. */
  private firstOnShared(program: Program, p: Task, pages: number): Image {
    const size = neededFor(program, pages)
    const { memory, isNew } = this.shared.memoryFor(program, p.home, size, pages > 0)
    // The program may say how large its memory is at least, and the engine compares.
    const had = Math.min(this.shared.grow(memory.number, size), size)
    const image = this.onShared(program, memory, true)
    const needsFreshData = !isNew && program.first.length > 0
    try {
      // Looking through a new one would make the browser fetch all of it, which can be gigabytes.
      if (!isNew) this.clear(image, memory.size.value, had)
      memory.size.value = size
      if (!needsFreshData && pages === 0) fillMemory(image, p)
    } catch (error) {
      image.spoiled = true
      this.give(image)
      throw error
    }
    if (needsFreshData) {
      // The bytes that came with the instance are gone now as well. Another one brings them again.
      this.shared.drop(image)
      return this.forSaved(this.onShared(program, memory, true), pages)
    }
    return this.forSaved(image, pages)
  }
}
