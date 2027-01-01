/** The Rust module in one Worker or in the page, and the small module beside each program that calls it. */
import { ofShared, ofWall, toShared } from "../../store/clock.ts"
import { type Broken, JS_TAG } from "../abi/gate.ts"
import { WasmWaitImport } from "../../memory/wasm-format.ts"
import { G } from "../tables/layout.ts"
import type { KernelLayout } from "../tables/memory.ts"
import { SOURCE_WORDS } from "../tables/files.ts"
import { type Question, PendingQuestions as Questions } from "../worker/task/questions.ts"
import { ring } from "../lane/layout.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { NO_PROGRAM } from "../worker/task/unfinished.ts"
import { AREA, WANTED_NAME } from "./area.ts"
import type { BrokenTables } from "./broken-tables.ts"
import { HostCalls, InvalidCaller, isOutOfStack, type Offers } from "./host-calls.ts"
import { THROWN } from "../abi/module-shape.ts"
import { Part } from "./part.ts"
import { Answer, Caller } from "./shared-numbers.ts"
import { addressesOf, areaOf, HeldPages, type Tables } from "./tables.ts"
import { type ResumeTransfer, type Waits, waitsOf } from "./waits.ts"

/** Compiled once by the page and sent to every Worker, with the memory that has the tables. */
export interface CoreModules extends Tables {
  readonly kernel: WebAssembly.Module
  readonly bridge: WebAssembly.Module
  /** The same code for a program whose threads share its memory: a module has to say which kind it wants. */
  readonly sharedBridge: WebAssembly.Module
}
/** A program that `beside` puts its calls in front of. */
export interface Joined {
  readonly memory: WebAssembly.Memory
  /** So many pages of the memory the program counts as its own. */
  readonly pages: () => number
  /** The process or thread that makes a call right now. */
  readonly slot: () => number
  readonly broken: Broken
}
type Wake = (address: number, count: number, offset: number) => number
interface BridgeExports {
  readonly current: WebAssembly.Global<"i32">
  readonly known: WebAssembly.Global<"i64">
  readonly wake: Wake
  readonly resume_transfer: ResumeTransfer
}
export type Imports = Record<string, Record<string, WebAssembly.ImportValue>>
/**
 * An instance of one of the core's modules. Its failure is a `LinkError` whenever the module is from another build. The engine throws
 * a `TypeError` for one that wants something from a whole module of imports that nobody offers.
 */
export function linked(
  module: WebAssembly.Module,
  imports: WebAssembly.Imports,
): WebAssembly.Exports {
  try {
    return new WebAssembly.Instance(module, imports).exports
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause
    throw Object.assign(new WebAssembly.LinkError(cause.message), { cause })
  }
}

/** The part beside one instance of a program. */
export class Beside {
  /** Wakes threads of the program that wait for a word of its memory. A Wasm function, for the program's own table. */
  readonly wake: Wake
  readonly resumeTransfer: ResumeTransfer
  constructor(
    private readonly globals: BridgeExports,
    private readonly core: RustCore,
  ) {
    this.wake = globals.wake
    this.resumeTransfer = globals.resume_transfer
  }
  /**
   * From now on this process calls. Nothing that a program can reach sets it. Its program may be smaller than the one before it in
   * this memory, so the module has to ask again how large it is.
   */
  enter(slot: number): void {
    this.globals.current.value = this.core.caller(slot)
    this.globals.known.value = 0n
  }
}
/** A call that the part beside programs offers. It exports it as `MODULE.NAME`, by the names of the import that it stands in for. */
interface Offered {
  readonly whole: string
  readonly module: string
  readonly name: string
}
export function offeredBy(bridge: WebAssembly.Module): readonly Offered[] {
  const functions = WebAssembly.Module.exports(bridge).filter(
    ({ kind, name }) => kind === "function" && name.includes("."),
  )
  return functions.map(({ name: whole }) => {
    const dot = whole.indexOf(".")
    return { whole, module: whole.slice(0, dot), name: whole.slice(dot + 1) }
  })
}
/** Waits for a word of the memory. Where no thread shares it they end the program, and the imports that were there before do that. */
const WAITS: ReadonlySet<string> = new Set(Object.values(WasmWaitImport))
// Without a mount handler the original import owns the whole call, including open-file lookup.
const originalLookup = (): boolean => true
const missing = (): never => {
  throw new Error("the program does not import this")
}

/** What the module needs from the Worker around it. It calls none of this while it has the lock. */
export interface Around {
  readonly at: KernelLayout
  readonly worker: number
  /** A process of this Worker may go on. */
  readonly onWake?: ((slot: number) => void) | undefined
  /**
   * Nobody has the file in a folder of the computer any more that has this ticket. It may be told twice. Answers 0, or a negative errno
   * when the computer has lost something of the file.
   */
  readonly onClosedInFolder?: ((ticket: number) => number) | undefined
  /** What the Worker for programs without the tables sleeps on, in a system that has one. */
  readonly bell?: { readonly words: Int32Array } | undefined
  /** The page has left something for whoever has the lock next. */
  readonly mutex: {
    readonly onDropped?: (() => void) | undefined
    readonly holder?: number
    /** The page may not wait for the lock. */
    readonly mayPark: boolean
  }
  /** The wake word of a thread that has to wait, as it was before anybody could wake it. */
  parkedAt: number
  /**
   * Waits until the lock is free, undoes what an earlier call of this Worker left half done, and throws in a Worker that was told
   * to stop. Whoever calls it takes the lock by itself then.
   */
  awaitLock(): void
  /** The file store, which notes things about a change that it is making. */
  readonly handles?: { forgetChange(): void } | undefined
  /** Whether a call has found the tables broken. */
  readonly broken?: Pick<BrokenTables, "found" | "mustBeWhole"> | undefined
}
/** What the module offers that takes no lock, so it always has an answer. */
interface AtOnce {
  version(): number
  file_over(caller: number): void
  tell(own: number): number
}
/** What the core needs of a `SystemImage`. */
export interface Programs {
  /** The number of the program for whose bytes this stands, or -1. */
  find(source: Int32Array): number
  sizeOf(program: number): number
  bytesOf(program: number): Uint8Array
  sourceOf(program: number): Int32Array
}
const NO_PROGRAMS: Programs = {
  find: () => -1,
  sizeOf: () => 0,
  bytesOf: () => new Uint8Array(),
  sourceOf: () => new Int32Array(SOURCE_WORDS),
}
/** Nobody has asked the lock's next holder for anything. */
const NO_NOTES = 0
const ALL_TERMINALS = -1

export class RustCore extends HostCalls {
  /** What the module offers. Programs reach only what the part beside them passes on. */
  readonly kernel: Offers
  readonly worker: number
  private bridgeCalls: readonly Offered[] | undefined
  /** Where this Worker's calls put bytes on their way between a program and the tables. */
  readonly stage: Uint8Array
  /** What a call takes from there. */
  readonly staged: Part
  /** What a long read takes from its pipe. */
  private readonly shown: Part
  private readonly tables: Uint8Array
  protected readonly words: Int32Array
  /** Where `more` is among them. */
  private readonly moreAt: number
  /** Where the bytes of a long write go. */
  readonly held: HeldPages
  /** What the last call has missed, in the places of `WANTED_NAME`. */
  private readonly wanted: Int32Array
  /** Whether this Worker looks after terminals, and whether there was one more note since it began to. */
  private isServing = false
  private isNoted = false
  /** How many more calls the programs of this Worker may make before one looks at the clock. */
  private budget: WebAssembly.Global | undefined
  /** `sim` is what the build for tests imports too. */
  constructor(
    readonly modules: CoreModules,
    public around: Around,
    sim: Imports = {},
    // The disk can link its instance before it has permission to clear its area.
    area = areaOf(modules, around.at, around.worker).fill(0),
  ) {
    super()
    const { at, worker } = around
    this.worker = worker
    this.words = new Int32Array(modules.tables.buffer)
    this.pending = new Questions(this.words.subarray(at.base))
    this.moreAt = (area.byteOffset + AREA.MORE) / Int32Array.BYTES_PER_ELEMENT
    this.stage = area.subarray(AREA.STAGE, AREA.STAGE + AREA.STAGE_BYTES)
    this.staged = new Part(this.stage)
    this.tables = new Uint8Array(modules.tables.buffer)
    this.shown = new Part(this.tables)
    this.held = new HeldPages(area, at)
    this.wanted = new Int32Array(area.buffer, area.byteOffset + AREA.WANTED, WANTED_NAME.WORDS)
    const host = {
      bad_caller: (caller: number) => {
        throw new InvalidCaller(`no process ${caller}`)
      },
      now: () => this.now(),
      moment: () => this.moment(),
      of_wall: (ms: number) => toShared(ofWall(ms)),
      woken: (slot: number) => this.woken(slot),
      ring: () => this.ring(),
      notes: () => this.notes(),
      measure: (slot: number) => this.measure(slot),
      ask: (slot: number, ino: number, what: number, hash: number, text: number, length: number) =>
        this.request(slot, ino, what, hash, { name: this.textAt(text, length) }),
      ask_contents: (slot: number, ino: number, what: number, hash: number, source: number) =>
        this.request(slot, ino, what, hash, { source: this.sourceAt(source).slice() }),
      program_of: (source: number) => this.contents.find(this.sourceAt(source)) + 1,
      show: (program: number, from: number, bytes: number) => {
        const all = this.contents.bytesOf(program - 1)
        this.stage.set(all.subarray(from, from + bytes))
        return all.length
      },
      fill_source: (program: number, source: number) => {
        const target = this.sourceAt(source)
        if (program === NO_PROGRAM) {
          target.set(this.given!.source)
          return this.given!.bytes.length
        }
        target.set(this.contents.sourceOf(program - 1))
        return this.contents.sizeOf(program - 1)
      },
      pour: (program: number, from: number, bytes: number) => {
        const all = program === NO_PROGRAM ? this.given!.bytes : this.contents.bytesOf(program - 1)
        this.held.add(all.subarray(from, from + bytes))
      },
      asked_over: (slot: number) => this.pending.withdraw(slot),
      closed: (ticket: number) => this.around.onClosedInFolder?.(ticket) ?? 0,
      spend: (calls: number) => this.spend(calls),
      random: (bytes: number) => this.random(bytes),
    }
    this.kernel = linked(modules.kernel, {
      kernel: { memory: modules.tables },
      at: addressesOf(modules, at, worker),
      host,
      ...sim,
    }) as Offers
    // One from another build, such as an old one in a cache, would write into the wrong words.
    if (this.atOnce.version?.() !== TABLES_VERSION)
      throw new WebAssembly.LinkError("the kernel's module was built for other tables")
  }
  get more(): number {
    return this.words[this.moreAt]! >>> 0
  }
  /** The page and programs use the bridge. The disk Worker only calls the kernel. */
  get offered(): readonly Offered[] {
    return (this.bridgeCalls ??= offeredBy(this.modules.bridge))
  }
  protected now(): number {
    return Date.now()
  }
  /**
   * On the clock of the times in the tables, which nobody sets. Those of files are on the other one. It is never before a moment that
   * another Worker was told earlier, see `clock.rs`.
   */
  moment(): number {
    // By the same function as waits, so that the two can be compared.
    return this.atOnce.tell(toShared(performance.now()))
  }
  /**
   * From when a wait counts, and what says whether it is over, on this Worker's own clock. A program can have read a moment that this
   * clock has not reached. What it waits for from there would otherwise end too early, by as much as the two clocks are apart.
   */
  waitNow(): number {
    const own = performance.now()
    const shared = toShared(own)
    const told = this.atOnce.tell(shared)
    // Without the way there and back, which rounds.
    return told > shared ? ofShared(told) : own
  }
  protected woken(slot: number): void {
    this.around.onWake?.(slot)
  }
  protected ring(): void {
    const { bell } = this.around
    if (bell) ring(bell.words)
  }
  /** The page has done something without the lock, and somebody may have to go on from there. */
  lookAfter(): void {
    if (Atomics.load(this.words, G.Notes) !== NO_NOTES) this.notes()
  }
  /**
   * The page or a call has left a note about a terminal, and nobody has the lock. When somebody has taken it by now, they do this
   * after giving it back.
   */
  protected notes(): void {
    // Wasm can call back while abandoning a failed save, before the host has reported the broken row.
    if (this.around.broken?.found()) return
    this.isNoted = true
    if (this.isServing) return
    this.isServing = true
    try {
      while (this.isNoted) {
        this.isNoted = false
        const answer = this.lookAfterTerminals()
        if (answer !== Answer.DONE) return
      }
    } catch (error) {
      // It was cut off somewhere, so whoever has the lock next looks after all of them.
      Atomics.or(this.words, G.Notes, ALL_TERMINALS)
      // The call before this one is over, and must not fail because its program's stack has no room for more.
      if (!isOutOfStack(error)) throw error
    } finally {
      this.isServing = false
    }
  }
  /** Notes in the tables how long a thread of this Worker has run until now, and how large its memory is. The host knows that. */
  onMeasure: ((slot: number) => void) | undefined
  protected measure(slot: number): void {
    this.onMeasure?.(slot)
  }
  /** What the processes of this Worker want from the page. The host tells the page of them. */
  pending: Questions
  /** 1 when the process has to wait for the answer. */
  protected request(
    slot: number,
    ino: number,
    what: number,
    hash: number,
    more: Pick<Question, "name" | "source">,
  ): number {
    return this.pending.request(slot, ino, what, hash, more) ? 1 : 0
  }
  /** The programs of the system. Files of them have their bytes only once somebody changes them. */
  private contents: Programs = NO_PROGRAMS
  readFrom(programs: Programs): void {
    this.contents = programs
  }
  /**
   * Keeps a pending file while its contents are on the way. Answers a descriptor of this process and one more, or 0 when the row has
   * something else by now or the file has its contents.
   */
  keepWaiting(slot: number, row: number, source: Int32Array): number {
    // What an earlier call has found out was about other contents.
    this.wanted[WANTED_NAME.PROGRAM] = NO_PROGRAM
    this.wanted.set(source, WANTED_NAME.SOURCE)
    return this.locked("keep_waiting", this.caller(slot), row)
  }
  /** What stands for the contents of a file, at this place in the memory. */
  private sourceAt(address: number): Int32Array {
    const at = address / Int32Array.BYTES_PER_ELEMENT
    return this.words.subarray(at, at + SOURCE_WORDS)
  }
  /** A name as a string with a character per byte. */
  private textAt(from: number, length: number): string {
    return String.fromCharCode(...new Uint8Array(this.modules.tables.buffer, from, length))
  }
  /** A call has done the work of so many more. */
  spend(calls: number): void {
    if (this.budget) this.budget.value -= calls
  }
  /** For the devices of random bytes. The browser fills no shared memory. */
  private random(bytes: number): void {
    this.stage.set(crypto.getRandomValues(new Uint8Array(bytes)))
  }
  private get atOnce(): AtOnce {
    return this.kernel as unknown as AtOnce
  }
  override fileOver(slot: number): void {
    this.atOnce.file_over(this.caller(slot))
  }
  /**
   * Copies bytes that a read has shown, from this place in the tables. They are still in their pipe, and nobody has the lock, so
   * they can be those of others by now. Only a program that is alone in its memory gets here.
   */
  lift(from: number, program: Uint8Array, to: number, bytes: number): void {
    program.set(this.shown.of(from, bytes), to)
  }
  /** Copies bytes of a program into the block that a write has got for them. Nobody else looks at it yet. */
  lower(from: Uint8Array, to: number): void {
    this.tables.set(from, to)
  }
  /**
   * Copies between the stage and a program's memory, for calls that move much, from there into the pages or the block that a long
   * write has taken, and from a pipe to the program for a long read. Nobody has the lock then. The part beside the program has looked
   * that the bytes are in the memory, and the stage ends where it ends.
   */
  private copies(memory: WebAssembly.Memory): Imports[string] {
    const { stage, staged, held } = this
    let program = new Uint8Array(memory.buffer)
    let part = new Part(program)
    // A memory that has grown has another buffer. The old one is empty then, or when threads share it, shorter.
    const reach = (end: number): void => {
      if (end <= program.length) return
      program = new Uint8Array(memory.buffer)
      part = new Part(program)
    }
    const partAt = (at: number, bytes: number): Uint8Array => {
      const from = at >>> 0
      reach(from + bytes)
      return part.of(from, bytes)
    }
    const fill = (from: number, offset: number, bytes: number): void =>
      stage.set(partAt(from, bytes), offset)
    const empty = (offset: number, to: number, bytes: number): void => {
      const from = to >>> 0
      reach(from + bytes)
      program.set(staged.of(offset, bytes), from)
    }
    const pour = (from: number, bytes: number): void => held.add(partAt(from, bytes))
    const lift = (from: number, to: number, bytes: number): void => {
      const at = to >>> 0
      reach(at + bytes)
      this.lift(from >>> 0, program, at, bytes)
    }
    const lower = (from: number, to: number, bytes: number): void =>
      this.lower(partAt(from, bytes), to >>> 0)
    const clear = (to: number, bytes: number): void => {
      const from = to >>> 0
      reach(from + bytes)
      program.fill(0, from, from + bytes)
    }
    return {
      fill: fill as WebAssembly.ImportValue,
      empty: empty as WebAssembly.ImportValue,
      pour: pour as WebAssembly.ImportValue,
      lift: lift as WebAssembly.ImportValue,
      lower: lower as WebAssembly.ImportValue,
      clear: clear as WebAssembly.ImportValue,
    }
  }
  /** How a program that sleeps in its calls waits, for `beside`. */
  readonly waitsOf = waitsOf
  /**
   * Makes the calls in a folder of the computer, where there can be one. It gets all that the part beside a program calls when the kernel
   * doesn't make a call, by `MODULE.NAME`, and may put something in front.
   */
  inFolder:
    | ((slow: Imports[string], program: Joined) => ((fd: number) => boolean) | void)
    | undefined
  /** What the part beside a program imports for a test. */
  protected test(_memory: WebAssembly.Memory): Imports {
    return {}
  }
  /**
   * Put the fast calls into the imports of a program with this memory, of which it counts so many `pages` as its own. The imports
   * that were there take over when a call cannot be fast, and when `budget` says that it is time to look at the clock. `waits` is
   * how the program waits, and `broken` gets what went wrong in a call.
   */
  beside(
    memory: WebAssembly.Memory,
    pages: () => number,
    imports: WebAssembly.Imports,
    budget: WebAssembly.Global,
    waits: Waits,
    broken: Broken,
  ): Beside {
    this.budget = budget
    const own = imports as Imports
    const isShared = memory.buffer instanceof SharedArrayBuffer
    const wanted = this.offered.map(({ whole, module, name }) => ({
      whole,
      from: own[module],
      name,
    }))
    const slow = Object.fromEntries(
      wanted.map(({ whole, from, name }) => [whole, from?.[name] ?? missing]),
    )
    const slot = (): number => (exports.current as WebAssembly.Global).value & Caller.SLOT
    const stage = this.copies(memory)
    const openFile = this.inFolder?.(slow, { memory, pages, slot, broken })
    stage.open_file = (openFile ?? originalLookup) as WebAssembly.ImportValue
    const exports = linked(isShared ? this.modules.sharedBridge : this.modules.bridge, {
      program: { memory, pages },
      kernel: this.kernel,
      stage,
      host: waits,
      slow,
      turns: { budget, broken, [THROWN[1]]: JS_TAG },
      ...this.test(memory),
    })
    for (const { whole, from, name } of wanted)
      if (from?.[name] && (isShared || !WAITS.has(name))) from[name] = exports[whole]!
    return new Beside(exports as unknown as BridgeExports, this)
  }
}
