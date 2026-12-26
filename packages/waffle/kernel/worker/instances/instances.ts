/**
 * The instances in which programs run: makes them, and keeps those of programs that have ended. Who gets one, and who waits for
 * that, is for `room.ts`. Who runs in one, and who gets it back, is the business of `host.ts`.
 */
import { type Kernel, NONE, type Task } from "../../core.ts"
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
import { MOST_PAGES, SharedImages } from "../shared-images.ts"
import { Slots } from "./slots.ts"

/** Makes an instance, in `memory` when there is one already. `given` is as for `instantiate`. */
type Begin = (program: Program, given: SharedMemory | Grow, memory?: WebAssembly.Memory) => Image

/** How many pages a memory for `program` has at least. A saved one had `pages`. */
const neededFor = ({ first }: Program, pages: number): number => Math.max(pages, first.pages)

export class Instances {
  readonly budget: MemoryBudget
  readonly slots: Slots
  readonly shared: SharedImages
  /**
   * So many pages the engine itself has refused in this Worker, and has given nobody as many since. The budget says nothing about
   * that.
   */
  refused = Infinity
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
    this.shared = new SharedImages(kernel, mostPages, this.budget, (known) =>
      options.shareMemory?.(known),
    )
    kernel.onStarving = (isExhausted) => this.slots.makeRoom(isExhausted)
  }

  /**
   * One for `program` in process `p`. With `pages` it is for a saved program, which needs that much room and its copies. Throws
   * when there is none now.
   */
  get(program: Program, p: Task, pages = 0): Image {
    program.runs++
    try {
      return program.shared ? this.firstOnShared(program, p, pages) : this.own(program, pages)
    } catch (error) {
      // That run is still to come.
      program.runs--
      // It has asked for them, and comes back after each round of those that give up something.
      this.slots.dropEmpty()
      if (isExhausted(error)) this.refused = Math.min(this.refused, neededFor(program, pages))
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
  /** One for another thread. */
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
    const kept = this.slots.take(program)
    if (kept) return this.forSaved(kept, pages)
    // Nobody has measured yet whether this is faster with the core in TypeScript too.
    const memory = this.kernel.core && this.slots.takeMemory(program)
    if (pages > 0) this.checkRoomFor(program, pages, memory)
    const image = this.forSaved(this.made(program, memory), pages)
    // What was here before says nothing about what the engine still has.
    if (!memory && neededFor(program, pages) >= this.refused) this.refused = Infinity
    return image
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
  /** The first instance of a process on a shared memory. With `pages` the caller puts a program into it. */
  private firstOnShared(program: Program, p: Task, pages: number): Image {
    const memory = this.shared.memoryFor(program, p.home)
    const size = neededFor(program, pages)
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
      return this.forSaved(this.onShared(program, memory), pages)
    }
    if (pages === 0) fillMemory(image, p)
    return this.forSaved(image, pages)
  }
}
