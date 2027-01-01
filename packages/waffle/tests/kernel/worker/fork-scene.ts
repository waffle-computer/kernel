/** A program with threads that forks, with real shared memories and no program in them. Somebody else may want all that there is. */
import type { WorkerKernel as Kernel } from "../../../kernel/worker/task/binding.ts"
import {
  G,
  M,
  MAX_MEMORIES,
  MEMORY_BASE,
  MemoryState,
  NONE,
} from "../../../kernel/tables/layout.ts"
import type { MemoryRoom } from "../../../kernel/tables/process.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { Instances } from "../../../kernel/worker/instances/instances.ts"
import { MemoryBudget } from "../../../kernel/worker/instances/memory-budget.ts"
import { Room } from "../../../kernel/worker/instances/room.ts"
import { type Image, PAGE, type Program, type Snapshot } from "../../../kernel/worker/program.ts"
import { reservedFor } from "../../../kernel/worker/settled.ts"
import { makeMemory, SharedImages } from "../../../kernel/worker/shared-images.ts"
import { PROGRAM_MAX_MEMORY_PAGES as USUAL } from "../../../memory/shared-memory-limits.ts"
import { giveMemory, needs, memoryCalls } from "../given-memory.ts"
import { makeWorld, newTask, newWorker, OTHER, USERS } from "../world.ts"

export const [PAGES, TABLES] = [10, 1]
/** Of a program that begins with more than others: what it has, and what it may have. */
export const LARGE = { pages: USUAL + 1, most: USUAL + 50 }
/** What one memory of the usual size takes of the page's limit. */
export const ONE = reservedFor(USUAL)
const SPARE = reservedFor(0)
const WORD_BITS = 32
/** More than anybody asks for. */
const PLENTY = 2 ** 30

/** When the engine has no memory: before it has made that of the next program, or only for its instance. */
export enum Refuses {
  Nothing,
  Memory,
  Instance,
}
export interface Given {
  /** So many pages of shared memory the page has room for beside those that are there. */
  readonly room?: number
  /** All shared memories may have so many pages together, and all programs. */
  readonly shared?: number
  readonly all?: number
  /** So many more shared memories there may be. */
  readonly rows?: number
  readonly isLarge?: boolean
  /** The same with other sizes than `LARGE`. */
  readonly large?: Readonly<typeof LARGE>
  /** Another program has left a shared memory with so many pages. */
  readonly left?: number
}
/** Another Worker takes whatever it can get, and never gives it back. */
class Greedy {
  isAwake = false
  constructor(
    private readonly kernel: Kernel,
    private readonly tasks: readonly Task[],
    private readonly limits: MemoryRoom,
  ) {}
  takeAll(): void {
    if (!this.isAwake) return
    for (const { slot } of this.tasks) if (this.kernel.keptFor(slot) === NONE) this.keep(slot, 1)
    const [first] = this.tasks as [Task]
    this.halving((pages) => this.keep(first.slot, this.hasIn(first.slot) + pages))
    const calls = memoryCalls(this.kernel)
    this.halving((pages) => calls.reserveMemory(pages, this.limits.all))
    const taken = this.kernel.memoryHeld() + this.kernel.sharedHeld()
    if (taken < this.limits.all)
      throw new Error(`the competing Worker left ${this.limits.all - taken} pages free`)
  }
  private hasIn(slot: number): number {
    const number = this.kernel.keptFor(slot)
    return number === NONE ? 0 : this.kernel.memoryAt(number).counts
  }
  private keep(slot: number, pages: number): boolean {
    const most = Math.max(1, Math.min(USUAL, this.kernel.memoryLeft(SPARE) - SPARE))
    return memoryCalls(this.kernel).keepMemory(
      slot,
      needs({ useful: -1, pages, most, spare: SPARE }),
      this.limits,
    )
  }
  private halving(take: (pages: number) => boolean): void {
    for (let pages = PLENTY; pages >= 1; pages /= 2) take(pages)
  }
}
/** The same host, and `between` runs before and after each call of it, and of what makes its changes. */
function withBetween<T extends object>(host: T, between: () => void): T {
  return new Proxy(host, {
    get(target, name) {
      const value: unknown = Reflect.get(target, name)
      if (name === "changes") return withBetween(value as object, between)
      if (typeof value !== "function") return value
      return (...given: unknown[]): unknown => {
        between()
        const answer: unknown = value.apply(target, given)
        between()
        return answer
      }
    },
  })
}

/** All shared memories may become so large together. Throws when the host has not taken that in. */
export function limitMemories({ changes, words }: Kernel, pages: number): void {
  changes.limitMemories(pages)
  const allowed = Atomics.load(words, G.MemoryLimit) - 1
  if (allowed !== pages) throw new Error(`expected a limit of ${pages} pages, got ${allowed}`)
}
/** The Worker has received this memory, and the table says so. */
export function learnMemory({ changes, words, worker }: Kernel, memory: number): void {
  changes.learnMemory(memory)
  const known = Atomics.load(words, MEMORY_BASE + memory * M.WORDS + M.Known + (worker >>> 5))
  if ((known & (1 << (worker % WORD_BITS))) === 0)
    throw new Error(`Worker ${worker} does not know memory ${memory}`)
}

/** So many pages of the page's limit are in use. */
const usedOf = (kernel: Kernel): number =>
  Array.from({ length: MAX_MEMORIES }, (_, number) => kernel.memoryAt(number))
    .filter(({ state }) => state !== MemoryState.None)
    .reduce((all, { most }) => all + most + SPARE, 0)

/** The tables with one Worker that has a program, and one that takes what it can get. */
function twoWorkers({ shared = PLENTY, all = PLENTY }: Given) {
  const world = makeWorld()
  const { kernel, tasks } = world
  const beside = newWorker(kernel.memory, world.at, OTHER, tasks)
  const others = Array.from({ length: MAX_MEMORIES }, () => newTask(beside, USERS[0]!))
  const greedy = new Greedy(beside.kernel, others, { shared, all })
  const mine = withBetween(kernel, () => greedy.takeAll())
  const budget = new MemoryBudget(mine, () => {}, { pages: all, spare: 0, small: 0, shared })
  const said: string[] = []
  const images = new SharedImages(mine, budget, { diagnostic: (text) => void said.push(text) })
  return { kernel, beside: beside.kernel, tasks, others, greedy, mine, budget, images, said }
}
/** A program that has a shared memory with `PAGES`, and what its Worker knows. */
export function begin(given: Given = {}) {
  const { left, isLarge = false, large = isLarge ? LARGE : undefined } = given
  const { kernel, beside, tasks, others, greedy, mine, budget, images, said } = twoWorkers(given)
  const [parent, child, other] = tasks as [Task, Task, Task]
  const { pages: has, most } = large ?? { pages: PAGES, most: USUAL }
  const made = (task: Task, pages: number): number => {
    const number = giveMemory(kernel, task.home, most, pages)
    images.learn({ number, memory: makeMemory(pages, most), most })
    return number
  }
  const number = made(parent, has)
  /** Another program leaves a memory that everybody knows. */
  const leaves = (pages: number): void => {
    learnMemory(beside, made(other, pages))
    memoryCalls(kernel).releaseMemory(other.slot)
  }
  if (left !== undefined) leaves(left)
  if (given.rows !== undefined) {
    const free = MAX_MEMORIES - (left === undefined ? 1 : 2)
    for (const { slot } of others.splice(given.rows - free)) giveMemory(kernel, slot, 1)
  }
  if (given.room !== undefined) limitMemories(kernel, usedOf(kernel) + given.room)
  const first = large ?? { pages: 1 }
  const program = { name: "threads", shared: true, first, tables: TABLES } as Program
  const place = { guest: { all: { length: has * PAGE } } }
  const imageOn = (on: number): Image => {
    const { memory } = images.get(on)
    const size = { value: has }
    return { program, place, number: on, memory, size, lenders: [] } as unknown as Image
  }
  const engine = { refuses: Refuses.Nothing }
  const get = (wanted: Program, { home }: Task, pages: number): Image => {
    if (engine.refuses === Refuses.Memory) throw new RangeError("Out of memory")
    const size = Math.max(pages, wanted.first.pages)
    const { memory } = images.memoryFor(wanted, home, size, pages > 0)
    images.grow(memory.number, size)
    if (engine.refuses === Refuses.Instance) throw new RangeError("Out of memory")
    return { ...imageOn(memory.number), program: wanted }
  }
  const [mayRefuse, getsCopies, give] = [() => false, () => true, () => {}]
  const fake = { budget, shared: images, mayRefuse, getsCopies, get, give }
  const instances = fake as unknown as Instances
  const room = new Room(mine, instances, undefined)
  const image = imageOn(number)
  /** `to` gets the memory of `from`, as in a fork that has been allowed. With `isShared` that one waits until it has it again. */
  const lend = (from: Task, to: Task, isShared = false): boolean => {
    const saved = { proc: from, pages: has, shared: isShared } as Snapshot
    if (!room.isKeptFor(saved, image)) return false
    room.passMemory(from, to)
    from.image = undefined
    to.image = image
    image.lenders.push(saved)
    return true
  }
  parent.image = image
  return {
    kernel,
    room,
    image,
    program,
    number,
    /** What the program has. */
    pages: has,
    engine,
    greedy,
    parent,
    child,
    other,
    others,
    images,
    /** What the page has heard. */
    said,
    lend,
    leaves,
    /** Makes its memory so large. */
    grow: (to: number) => images.grow(number, to),
    /** Which memories the processes run in. */
    memories: () => [parent, child, other].map(({ slot }) => kernel.memoryOf(slot)),
    /** How many pages are kept beside those that memories have. */
    kept: () => kernel.sharedHeld() - kernel.sharedMade(),
    /** So many pages the page still lets shared memories become. */
    left: () => kernel.memoryLeft(SPARE),
  }
}
