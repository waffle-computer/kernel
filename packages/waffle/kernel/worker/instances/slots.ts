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
import { GLOBAL_PREFIX } from "../first-memory.ts"
import { dropLarge, type Image, PAGE, type Program, sizeOf, weightOf } from "../program.ts"
import type { MemoryBudget } from "./memory-budget.ts"

export interface SlotLimits {
  /** How many instances a Worker keeps at least, and how many pages they have together. With 0 `slots` it never keeps any. */
  readonly slots: number
  readonly pages: number
  /** How many pages larger than a new memory a kept one may be. It cannot shrink. */
  readonly grown: number
  /** After so long without a program that runs, a Worker keeps only `rested` pages, those used last. It remembers what ran at the same time for once to twice that long. */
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

export class Slots {
  /** The one used last is at the end. */
  private readonly idle: Image[] = []
  private pages = 0
  private readonly running = new Set<Image>()
  /** The most that ran here at the same time since the last `ease`, and between that and the one before. */
  private busiest = NOTHING
  private busiestBefore = NOTHING
  /** Empty memories for later programs, and what the last new one asked of its memory. */
  private readonly empty: WebAssembly.Memory[] = []
  private asked: Program["outside"]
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
    private readonly budget: Pick<MemoryBudget, "count" | "empty" | "gone" | "memories">,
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
  take(program: Program): Image | undefined {
    const at = this.idle.findLastIndex((image) => image.program === program)
    if (at < 0) return undefined
    const [image] = this.idle.splice(at, 1) as [Image]
    this.pages -= weightOf(image)
    if (image.used) this.putBack(image)
    if (this.fresh) this.check(image, "taken")
    this.counts.reused++
    return image
  }
  /**
   * A memory for a new instance of `program`, as empty as a new one. It may be smaller. When no instance begins in it, it is let
   * go. Undefined when there is none, or when instances make their memories themselves.
   */
  takeMemory(program: Program): WebAssembly.Memory | undefined {
    const { outside } = program
    if (!outside) return undefined
    if (outside.maximum !== this.asked?.maximum) this.dropEmpty()
    this.asked = outside
    const memory = this.empty.pop() ?? this.passOn(program)
    if (memory) this.dead++
    return memory
  }
  /**
   * That of a program that has run only once, and may never come back. WebKit collects garbage for each new memory once its
   * fast places are taken. A program that comes back keeps its instance from then on, so it gets a memory of its own, and none
   * that a third one has to miss later.
   */
  private passOn({ outside, runs, first: { pages } }: Program): WebAssembly.Memory | undefined {
    if (runs > 1 || this.budget.memories < (this.most.own ?? OWN)) return undefined
    const at = this.idle.findIndex(
      (image) =>
        image.program.runs === 1 &&
        image.program.outside !== undefined &&
        image.program.outside.maximum === outside?.maximum &&
        sizeOf(image) <= pages + this.most.grown,
    )
    if (at < 0) return undefined
    const [image] = this.idle.splice(at, 1) as [Image]
    this.pages -= weightOf(image)
    if (image.used) this.putBack(image)
    const { first, tables } = image.program
    // They go with the old instance.
    this.budget.count(-tables)
    image.exports.__waffle_clear(first.from, first.from + first.bytes.length)
    this.counts.passedOn++
    return image.memory
  }
  private makeEmpty(): void {
    const { own = OWN, ahead = AHEAD } = this.most
    while (this.asked && this.empty.length < ahead) {
      const memory = this.budget.empty(this.asked.maximum, own)
      if (!memory) return
      this.empty.push(memory)
      this.counts.ahead++
    }
  }
  /** There are none until the next new program, or somebody without room would have them made and dropped again and again. */
  dropEmpty(): void {
    this.asked = undefined
    this.dead += this.empty.length
    while (this.empty.pop()) this.budget.gone(1)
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
    const isTooLarge = sizeOf(image) > program.first.pages + this.most.grown
    if (spoiled || !program.again || isTooLarge || this.most.slots === 0) return this.drop(image)
    image.used = true
    this.idle.push(image)
    this.pages += weightOf(image)
    this.shrinkBeside(left)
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
  /** Those unused for longest go first. */
  private shrink(slots: number, pages: number): void {
    while (this.idle.length > slots || this.pages > pages) {
      const oldest = this.idle.shift()!
      this.pages -= weightOf(oldest)
      this.drop(oldest)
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
  /** The Worker has had nothing to do for `restMs`. */
  rest(): void {
    this.forgetUse()
    this.shrink(this.most.slots, this.most.rested ?? RESTED)
    if (dropLarge()) this.dead++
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
   * A program finds no memory, here or in another Worker. What was let go counts no more at once. The engine is asked to
   * collect it, which can take milliseconds, so that happens once for what was let go. Only with `isExhausted`, when an engine
   * had no memory, may another attempt collect what the last one has not.
   */
  makeRoom(isExhausted = false): void {
    this.dead += this.others()
    for (const image of this.idle.splice(0)) this.drop(image)
    this.pages = 0
    this.forgetUse()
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
  if (names.length === 0) return "no globals to compare"
  const other = names.find((name) => !Object.is(values[name]!(), first[name]!()))
  return other && `${other} is ${String(values[other]!())} and not ${String(first[other]!())}`
}
