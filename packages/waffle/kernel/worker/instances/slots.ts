/**
 * Keep the instances of programs that have ended, so that the next run needs no new one. One slot belongs to one running
 * program at a time, and only the same program gets the instance again. Before that it is put back to how a new instance
 * is, when its Worker has nothing else to do or at the latest when it is taken. Another program may get its memory, see
 * `takeMemory`.
 *
 * Programs that ran at the same time may well do so again, as the commands of an agent or of `make -j` do. So for a while a
 * Worker may keep more than its limits, as long as that and what runs are together no more than what ran here at once.
 *
 * WebKit takes milliseconds to make a memory, and from the fourth on it collects garbage for each. So a Worker with nothing
 * else to do also makes a few empty ones, and the first commands that somebody types need not wait for that.
 */
import { PROGRAM_MAX_MEMORY_PAGES } from "../../../memory/shared-memory-limits.ts"
import { GLOBAL_PREFIX, type OutsideMemory, PAGE_LIMIT } from "../first-memory.ts"
import { NONE } from "../../tables/layout.ts"
import { isPackedModule } from "../packed.ts"
import { dropLarge, type Image, PAGE, type Program, sizeOf, weightOf } from "../program.ts"
import { KeptBack, type Starter } from "./kept-back.ts"
import type { MemoryBudget } from "./memory-budget.ts"

export interface SlotLimits {
  /**
   * How many instances a Worker keeps at most, and how many pages they have together. For a while after many ran at the same time
   * it may have more, and what it keeps back for a program on its way stays in any case. With 0 `slots` it never keeps any.
   */
  readonly slots: number
  readonly pages: number
  /** How many pages larger than a new memory a kept one may be. It cannot shrink. */
  readonly grown: number
  /**
   * After so long without a program that runs, a Worker keeps only `rested` pages, those used last, and what it keeps back. It
   * remembers what ran at the same time for once to twice that long.
   */
  readonly restMs?: number
  readonly rested?: number
  /** While the programs of the page have fewer memories than this, each gets one of its own. */
  readonly own?: number
  /** So many empty memories wait in a Worker for programs that are new there, as long as the page has fewer than `own`. */
  readonly ahead?: number
}
/** Allow 64 pages of growth so repeated sorts (+51 pages) avoid a new memory and a WebKit collection. */
const LIMITS: SlotLimits = { slots: 12, pages: 480, grown: 64 }
/** A person reads what a command printed, and types the next one. `clear` and its like still find their instance. */
const REST_MS = 10_000
const RESTED = 64
/** WebKit has fast places for eight memories in a page, and the tables are in one of them. */
const OWN = 7
/** With what the shell and a command before it leave, that is enough for `echo hello | cat | wc -c`. */
const AHEAD = 2
/** What some instances have together. */
interface Use {
  readonly memories: number
  readonly pages: number
}
const NOTHING: Use = { memories: 0, pages: 0 }
const larger = (a: Use, b: Use): Use => ({
  memories: Math.max(a.memories, b.memories),
  pages: Math.max(a.pages, b.pages),
})

export interface SlotCounts {
  /** New instances, runs in a kept one, and instances that were given up. */
  made: number
  reused: number
  dropped: number
  /** Memories that went to a new instance of another program. */
  passedOn: number
  /** Empty memories that were made for later. */
  ahead: number
  /** Comparisons with an instance that never ran, and what they found. */
  checked: number
  readonly wrong: string[]
}

/** What a program asks for, as long as nobody knows. */
const USUAL: OutsideMemory = { initial: 1, maximum: PROGRAM_MAX_MEMORY_PAGES }

interface Empty {
  readonly memory: WebAssembly.Memory
  readonly outside: OutsideMemory
  /** It was only made because a program was given away. */
  readonly isExtra: boolean
}

export class Slots {
  /** The one used last is at the end. */
  private readonly idle: Image[] = []
  private pages = 0
  private readonly running = new Set<Image>()
  /** The most that ran here at the same time since the last `ease`, and between that and the one before. */
  private busiest = NOTHING
  private busiestBefore = NOTHING
  /** Empty memories for later programs, and what the last new one asked of its memory. */
  private readonly empty: Empty[] = []
  private asked: Program["outside"]
  private readonly keptBack = new KeptBack()
  /** Instances let go since this Worker last asked its engine to collect. */
  private dead = 0
  /** That time the engine had a memory to give, so it may have collected nothing. */
  private isUnsure = false
  readonly counts: SlotCounts = {
    made: 0,
    reused: 0,
    dropped: 0,
    passedOn: 0,
    ahead: 0,
    checked: 0,
    wrong: [],
  }
  /** With `fresh`, which makes an instance that nobody runs, every kept one is compared with it. */
  constructor(
    private readonly budget: Pick<
      MemoryBudget,
      "count" | "empty" | "emptyFor" | "gone" | "memories"
    >,
    private readonly most = LIMITS,
    private readonly fresh?: (program: Program) => Image,
    /** Lets go of what this Worker keeps elsewhere, and answers how many instances those were. */
    private readonly others: () => number = () => 0,
    /** Asks the engine to collect, see `hasMemory`. */
    private readonly mayNotCollect = hasMemory,
  ) {}

  /** What they and the empty memories have, in pages. */
  get held(): number {
    return this.pages + this.empty.length
  }
  /** The kept instance of `program` for the process `p`. */
  take(program: Program, p: Starter): Image | undefined {
    const at = this.idle.findLastIndex((image) => image.program === program)
    if (at < 0 || !this.mayTake(program.outside, p)) return undefined
    const image = this.takeIdle(at)
    if (image.used) this.putBack(image)
    if (this.fresh) this.check(image, "taken")
    this.counts.reused++
    return image
  }
  private takeIdle(at: number): Image {
    const [image] = this.idle.splice(at, 1) as [Image]
    this.pages -= weightOf(image)
    return image
  }
  /**
   * A memory for a new instance of `program` in the process `p`, as empty as a new one. It may be smaller. When no instance
   * begins in it, it is let go. Undefined when there is none, or when instances make their memories themselves.
   */
  takeMemory(program: Program, p: Starter): WebAssembly.Memory | undefined {
    const { outside } = program
    if (!outside) return undefined
    this.dropEmptyIf((empty) => empty.outside.maximum !== outside.maximum)
    this.asked = outside
    const memory = this.memoryFor(program, outside, p)
    if (memory) this.dead++
    return memory
  }
  private memoryFor(
    program: Program,
    outside: OutsideMemory,
    p: Starter,
  ): WebAssembly.Memory | undefined {
    const isKept = this.keptBack.has(p, outside)
    const old = this.passedOn(program)
    const mayBegin = isKept || old >= 0 || this.emptyAt(outside) >= 0
    if (!mayBegin || !this.mayTake(outside, p)) return undefined
    if (this.emptyAt(outside) < 0 && old >= 0) return this.handOn(this.takeIdle(old))
    // Nobody would hear that there is none. So when the engine has no more, it gets that of another program, which may come back.
    if (this.emptyAt(outside) < 0 && this.makeExtra(outside) !== undefined) {
      const oldest = this.oldest(outside)
      return oldest < 0 ? undefined : this.handOn(this.takeIdle(oldest))
    }
    return this.empty.splice(this.emptyAt(outside), 1)[0]!.memory
  }
  private emptyAt({ maximum }: OutsideMemory): number {
    return this.empty.findLastIndex(({ outside }) => outside.maximum === maximum)
  }
  /**
   * That of a program that has run only once, and may never come back. WebKit collects garbage for each new memory once its
   * fast places are taken. A program that comes back keeps its instance from then on, so it gets a memory of its own, and none
   * that a third one has to miss later.
   */
  private passedOn({ outside, runs, first: { pages } }: Program): number {
    if (runs > 1 || this.budget.memories < (this.most.own ?? OWN)) return NONE
    return this.idle.findIndex(
      (image) =>
        image.program.runs === 1 &&
        image.program.outside !== undefined &&
        image.program.outside.maximum === outside?.maximum &&
        sizeOf(image) <= pages + this.most.grown,
    )
  }
  /** The instance unused for longest in whose memory a program that asks for such a one can begin. */
  private oldest({ maximum }: OutsideMemory): number {
    return this.idle.findIndex(({ program: { outside } }) => outside && outside.maximum === maximum)
  }
  private handOn(image: Image): WebAssembly.Memory {
    if (image.used) this.putBack(image)
    const { first, tables } = image.program
    // They go with the old instance.
    this.budget.count(-tables)
    image.exports.__waffle_clear(first.from, first.from + first.bytes.length)
    this.counts.passedOn++
    return image.memory
  }
  private makeEmpty(): void {
    const { asked, most } = this
    const { own = OWN, ahead = AHEAD } = most
    if (!asked) return
    while (this.empty.length < ahead) {
      const memory = this.budget.empty(asked.maximum, own)
      if (!memory) return
      this.addEmpty(memory, asked, false)
    }
  }
  private addEmpty(memory: WebAssembly.Memory, outside: OutsideMemory, isExtra: boolean): void {
    this.empty.push({ memory, outside, isExtra })
    this.counts.ahead++
  }

  // For programs that begin in other Workers

  /**
   * Keeps back enough for the process `p` to begin here as `program` if it comes back, for as long as it `isStarting`. Answers what
   * the engine has said when there is too little and it had no more. What a program asks for is known only once it is compiled. Until
   * then it counts as one that asks for what nearly all do.
   */
  keepBack(program: Program, p: Starter, isStarting: () => boolean): unknown {
    const { outside = USUAL } = program
    // For an earlier program of `p`, which began elsewhere.
    this.keptBack.end(p, outside)
    const why = this.hasFree(outside) ? undefined : this.makeExtra(outside)
    if (why === undefined) this.keptBack.add(p, outside, isStarting)
    return why
  }
  /** Whether `p` may have one of those that are here. When all are kept back, there has to be another one first. */
  private mayTake(outside: Program["outside"], p: Starter): boolean {
    if (!outside || this.keptBack.isEmpty) return true
    this.keptBack.end(p, outside)
    return this.hasFree(outside) || this.makeExtra(outside) === undefined
  }
  /** Whether more are here than have to stay. */
  private hasFree(outside: OutsideMemory): boolean {
    const has = this.countOf(outside)
    if (has > this.keptBack.of(outside)) return true
    this.keptBack.forgetBegun()
    return has > this.keptBack.of(outside)
  }
  private mayGo(outside: Program["outside"]): boolean {
    return !outside || this.keptBack.isEmpty || this.hasFree(outside)
  }
  /** In how many of those that are here a program can begin that asks for such a memory. */
  private countOf({ maximum }: OutsideMemory): number {
    let count = 0
    for (const { outside } of this.empty) if (outside.maximum === maximum) count++
    for (const { program } of this.idle)
      if (program.outside && program.outside.maximum === maximum) count++
    return count
  }
  /** Undefined, or what the engine has said. */
  private makeExtra(outside: OutsideMemory): unknown {
    try {
      this.addEmpty(this.budget.emptyFor(outside.maximum), outside, true)
      return undefined
    } catch (error) {
      return error
    }
  }

  /** There are none until the next new program, or somebody without room would have them made and dropped again and again. */
  dropEmpty(): void {
    this.asked = undefined
    this.dropEmptyIf(() => true)
  }
  /** Those that are kept back stay. */
  private dropEmptyIf(isOver: (empty: Empty) => boolean): void {
    for (let at = this.empty.length - 1; at >= 0; at--) {
      const empty = this.empty[at]!
      if (!isOver(empty) || !this.mayGo(empty.outside)) continue
      this.empty.splice(at, 1)
      this.budget.gone(1)
      this.dead++
    }
  }
  /** Something else in this Worker had a memory and is done with it. The engine has to collect that too before others can have it. */
  leftBehind(): void {
    this.dead++
  }
  /** A new instance has begun in such a memory. Its globals are new. */
  begun(image: Image): void {
    this.dead--
    if (this.fresh) this.check(image, "in the memory of another program", differentMemory)
  }
  /** The program in `image` is gone. */
  give(image: Image): void {
    if (this.idle.includes(image) || image.lenders.length > 0)
      throw new Error(`${image.program.name} is not free`)
    const left = this.without(image)
    const { program, spoiled } = image
    const mayNotStay = spoiled || !program.again || this.isTooLarge(image)
    if (mayNotStay || this.most.slots === 0) return this.drop(image)
    image.used = true
    this.idle.push(image)
    this.pages += weightOf(image)
    this.shrinkBeside(left)
  }
  private isTooLarge(image: Image): boolean {
    const size = sizeOf(image)
    // The address behind the last page is 0 for `__waffle_clear` then, and it would clear nothing.
    return size >= PAGE_LIMIT || size > image.program.first.pages + this.most.grown
  }
  /** A program runs in `image` from now on. What is kept for others makes way for it. */
  runs(image: Image): void {
    this.running.add(image)
    this.shrinkBeside(this.noteUse())
  }
  /** What the programs that run here have in memories of their own. */
  get inUse(): Use {
    let pages = 0
    for (const image of this.running) pages += weightOf(image)
    return { memories: this.running.size, pages }
  }
  private noteUse(): Use {
    const { inUse } = this
    this.busiest = larger(this.busiest, inUse)
    return inUse
  }
  /** Nobody runs in `image` any more. Answers what the others have. */
  private without(image: Image): Use {
    // It may have grown since it began.
    const { memories, pages } = this.noteUse()
    // One that could not be made ready never ran.
    if (!this.running.delete(image)) return { memories, pages }
    return { memories: memories - 1, pages: pages - weightOf(image) }
  }
  private shrinkBeside(inUse: Use): void {
    const most = larger(this.busiest, this.busiestBefore)
    this.shrink(
      Math.max(this.most.slots, most.memories - inUse.memories),
      Math.max(this.most.pages, most.pages - inUse.pages),
    )
  }
  /** Those unused for longest go first. Those that are kept back stay. */
  private shrink(slots: number, pages: number): void {
    let at = 0
    while (at < this.idle.length && (this.idle.length > slots || this.pages > pages)) {
      if (this.mayGo(this.idle[at]!.program.outside)) this.drop(this.takeIdle(at))
      else at++
    }
  }
  get keptPages(): number {
    return this.pages
  }
  get restMs(): number {
    return this.most.restMs ?? REST_MS
  }
  /** Another `restMs` is over, whether the Worker had something to do or not. */
  ease(): void {
    this.busiestBefore = this.busiest
    this.busiest = this.inUse
    this.shrinkBeside(this.busiest)
  }
  /**
   * The Worker has had nothing to do for `restMs`. Answers whether something may have stayed only for a program that is still on its
   * way. Nobody says when that one begins, so then the Worker has to rest once more.
   */
  rest(): boolean {
    this.keptBack.forgetBegun()
    const { slots, rested = RESTED, own = OWN } = this.most
    this.forgetUse()
    this.shrink(slots, rested)
    // While the page has few, they are as good as any other.
    this.dropEmptyIf(({ isExtra }) => isExtra && this.budget.memories > own)
    if (dropLarge()) this.dead++
    this.letCollect()
    return !this.keptBack.isEmpty
  }
  private letCollect(): void {
    if (this.dead === 0 && !this.isUnsure) return
    this.dead = 0
    this.isUnsure = false
    collect()
  }
  private forgetUse(): void {
    this.busiest = NOTHING
    this.busiestBefore = NOTHING
  }
  /** The Worker has nothing else to do. */
  tidy(): void {
    for (const image of this.idle) if (image.used) this.putBack(image)
    this.makeEmpty()
  }
  private putBack(image: Image): void {
    putBack(image)
    image.used = false
    if (this.fresh) this.check(image, "put back")
  }
  private drop(image: Image): void {
    this.budget.gone(weightOf(image))
    this.counts.dropped++
    this.dead++
  }
  /**
   * A program finds no memory, here or in another Worker. What was let go counts no more at once, and only as much as is kept back
   * stays. The engine is asked to collect it, which can take milliseconds, so that happens once for what was let go. Only with
   * `isExhausted`, when an engine had no memory, may another attempt collect what the last one has not.
   */
  makeRoom(isExhausted = false): void {
    this.dead += this.others()
    this.forgetUse()
    this.shrink(0, 0)
    this.dropEmpty()
    if (dropLarge()) this.dead++
    const mayHelp = this.dead > 0 || (isExhausted && this.isUnsure)
    if (!mayHelp) return
    this.dead = 0
    this.isUnsure = this.mayNotCollect()
  }
  private check(image: Image, when: string, compare = difference): void {
    this.counts.checked++
    const found = compare(image, this.fresh!(image.program))
    if (found && this.counts.wrong.length < 20)
      this.counts.wrong.push(`${image.program.name} ${when}: ${found}`)
  }
}

/**
 * Whether the engine has a memory to give. No engine has a call to collect, but WebKit does it for each new memory once its fast
 * places are taken, and V8 when it has none.
 */
function hasMemory(): boolean {
  try {
    new WebAssembly.Memory({ initial: 1, maximum: 1 })
    return true
  } catch {
    // Collected, and still no room.
    return false
  }
}

/** More than a browser gives to one buffer, but not so much that V8, whose limit is 32 GiB, says no without trying. */
const TOO_MUCH = 2 ** 34
/**
 * A V8 with nothing to do keeps its garbage. Asked for a buffer that it cannot make, it collects everything first. The
 * others collect by themselves some seconds after a Worker has gone quiet.
 */
function collect(): void {
  try {
    new ArrayBuffer(TOO_MUCH)
  } catch {
    // As expected.
  }
}

function putBack({ exports, place: { guest }, program: { first }, resetCopies }: Image): void {
  const { all } = guest
  const used = exports.__waffle_reset() * PAGE
  for (const reset of resetCopies) reset()
  exports.__waffle_clear(0, first.from)
  all.set(first.bytes, first.from)
  exports.__waffle_clear(first.from + first.bytes.length, used)
  // A program that keeps to its size left nothing here.
  if (all.length > used) exports.__waffle_clear(used, all.length)
}

/** The first byte or global that is not as in an instance that never ran. */
const difference = (image: Image, fresh: Image): string | undefined =>
  differentMemory(image, fresh) ?? differentGlobal(image, fresh)

function differentMemory(image: Image, fresh: Image): string | undefined {
  const [mine, theirs] = [image, fresh].map(
    ({
      place: {
        guest: { bytes },
      },
    }) => new Int32Array(bytes.buffer),
  ) as [Int32Array, Int32Array]
  for (let i = 0; i < mine.length; i++)
    if (mine[i] !== (i < theirs.length ? theirs[i] : 0))
      return `${mine[i]} at address ${i * Int32Array.BYTES_PER_ELEMENT}`
  return undefined
}
function differentGlobal(image: Image, fresh: Image): string | undefined {
  const [values, first] = [image, fresh].map(
    ({ exports }) => exports as unknown as Record<string, () => unknown>,
  ) as [Record<string, () => unknown>, Record<string, () => unknown>]
  const names = Object.keys(values).filter((name) => name.startsWith(GLOBAL_PREFIX))
  // Whoever prepares a program here can ask for functions that show them. The build of a packed one leaves those out.
  if (names.length === 0 && isPackedModule(image.program.module!)) return undefined
  if (names.length === 0) return "no globals to compare"
  const other = names.find((name) => !Object.is(values[name]!(), first[name]!()))
  return other && `${other} is ${String(values[other]!())} and not ${String(first[other]!())}`
}
