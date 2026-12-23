/**
 * What every Worker does with programs: compile and start them, lend an instance to a forked child, and
 * give it back. How a program waits is the business of `suspend-host.ts` and `park-host.ts`.
 */
import { BLOCK, type ExecRequest, GONE, type SpawnRequest, type StringBlock } from "../abi/calls.ts"
import { candidates, interpreterArguments, interpreterOf } from "../abi/exec-request.ts"
import { clearSeat, type Entrance, type Placement } from "../abi/placement.ts"
import { LEAVE } from "../abi/trap.ts"
import { EACCES, EAGAIN, ELOOP, ENOEXEC, ENOMEM, FT_FILE, SignalMode } from "../abi/wire.ts"
import {
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type StoreStat as Stat,
  Time,
  CombinedCalls,
  type Lifecycle,
  type Files,
  Condemned,
  type JobRequest,
  Kernel,
  MaskChange,
  exited,
  F,
  FD_PREOPEN,
  FileKind,
  Job,
  LEAVING,
  MAX_SIGNAL,
  NONE,
  P,
  Signal,
  signaled,
  THREAD_OVER,
  wasSignaled,
  type Question,
  type Preparing,
  type Reading,
  Task,
  type ThreadEntry,
} from "../core.ts"
import { nsAt } from "../../store/time.ts"
import { grow, type KnownMemory, MOST_PAGES, SharedImages } from "./shared-images.ts"
import type { Admit } from "./admission.ts"
import { compileNow, forkInside, isMadeFor } from "./compile.ts"
import { type Callers, callersNow, copiesIn, ForkMap } from "./fork-stack.ts"
import { stepped } from "../../../../lab/combined/core/checked.ts"
import {
  adopt,
  arenaOf,
  type Compiled,
  copyMemory,
  engine,
  fillMemory,
  forget,
  type Image,
  instantiate,
  heldBy,
  isCaptured,
  makeForkable,
  makePlace,
  PAGE,
  pagesOf,
  Program,
  restore,
  rewind,
  rootsOf,
  save,
  type SharedMemory,
  type Snapshot,
  spareMemory,
  whole,
} from "./program.ts"
import { MemoryBudget, type MemoryLimits } from "./memory-budget.ts"
import { type SlotLimits, Slots } from "./slots.ts"
import type { SystemImage } from "../late/system-image.ts"

const FAULT_STATUS = 1
const CANNOT_START = 126
const SCRIPT_LINE = 256
/** Of a program's file at a time. Its pages have to be in memory together. */
const READ_BYTES = 1 << 18
/** How often one script may name another as its interpreter, as on Linux. */
const MAX_SCRIPTS = 5
/** How often and how long to wait for other Workers to give up memories when the engine has no room. */
const ROOM_TRIES = 8
const ROOM_WAIT_MS = 25
/** The tables count a program's time in units of 0.01 ms. */
const TIME_UNITS = 100
/** Programs in files that users made, which a Worker keeps compiled. */
const MOST_OTHERS = 32
const encoder = new TextEncoder()
type JobKind = Pick<JobRequest, "kind" | "value" | "arena" | "from">
const START: JobKind = { kind: Job.Exec, value: 0, arena: 0, from: 0 }

/** How a program waits. */
export enum Wait {
  /** Its stack is put aside (JSPI), and its Worker runs another one. */
  SUSPEND = "suspend",
  /** Its Worker sleeps, so every waiting program needs one of its own. */
  PARK = "park",
}
/** When a program goes to another Worker instead of the one its parent is in. */
export enum Spread {
  /** Never. */
  NONE = "none",
  /** When something else here has used up its turn and wants to go on. If no Worker is free, it waits for one that the page adds. */
  CROWDED = "crowded",
  /** Also when it is part of a background job and a Worker is free. */
  BUSY = "busy",
  /** And for every stage of a pipeline. */
  STAGES = "stages",
}
export interface HostOptions {
  readonly sliceMs?: number
  /** The same while its parent waits to get the shared instance back. */
  readonly lentSliceMs?: number
  /** The same once another Worker has woken a program that waits here. */
  readonly wakeSliceMs?: number
  /** Look at the clock after this many system calls, or this much data. */
  readonly meteredCalls?: number
  readonly spread?: Spread
  /** Which instances of ended programs a Worker keeps. */
  readonly kept?: SlotLimits
  readonly memory?: MemoryLimits
  /** Compare every kept instance with one that never ran. For tests. */
  readonly checked?: boolean
  /** Let a test stop this Worker at any store of the calls in `core/`. */
  readonly stepped?: boolean
  /** Tell the page what a process waits for. */
  readonly want?: (question: Question) => void
  readonly trace?: (line: string) => void
  readonly diagnostic?: (text: string) => void
  /** Programs that run JavaScript in their Worker, see `lab/threads/lane`. */
  readonly lanes?: readonly string[]
  /** Print every call that comes over a lane. */
  readonly traceLanes?: boolean
  /** Tell the other Workers about a program that this one compiled. */
  readonly share?: (compiled: Compiled) => void
  /** Tell them about a shared memory that this one made, and how many pages such a memory may have. */
  readonly shareMemory?: (known: KnownMemory) => void
  readonly mostPages?: number
  /** Ask for a call after a turn of the event loop. Bun handles many port messages in one turn, so it needs another way. */
  readonly askTurn?: (turn: () => void) => void
  /**
   * Make a program ready to run. `checked` adds what the comparison of kept instances needs. The signal comes when nobody
   * waits for it any more. A `CompileError` says that the program is wrong, and any other error that it could not be done now.
   */
  readonly compile: (
    id: number,
    source: Uint8Array<ArrayBuffer>,
    checked: boolean | undefined,
    signal: AbortSignal,
  ) => Promise<Compiled>
  /** Makes programs from files ready in a Worker that cannot wait for it. */
  readonly admit?: Admit
  /** Get the module that its forked processes go on in. Asked for when it first forks, and again for the second `file`. */
  readonly companion: (
    source: Uint8Array<ArrayBuffer>,
    module: WebAssembly.Module,
    file: number,
    signal: AbortSignal,
  ) => Promise<WebAssembly.Module>
  /** False: don't look at the stack before a fork, so that a missing copy is found after it. For tests. */
  readonly foresees?: boolean
}
export interface Counters {
  forks: number
  splits: number
  execs: number
  suspends: number
  turns: number
  /** Programs started in, and shells moved to, another Worker. */
  sent: number
  moved: number
  taken: number
  /** From when those were sent until they began here: all together, and the longest, in milliseconds. */
  takenMs: number
  takenMostMs: number
  /** How often the engine had no room for a memory. */
  starved: number
  /** Threads that began here. */
  threads: number
  /** Forks that needed the second file of copies, though the look at the stack before them had not shown it. */
  unforeseen: number
}

const MANY_LOOKS = 100
/** What another Worker must have to go on with a process of `program` that this one has captured. */
export const resumeJob = ({ companions }: Program): Job =>
  companions.length > 1 ? Job.ResumeWhole : Job.Resume
const mapOf = (program: Program): ForkMap => (program.forkMap ??= new ForkMap(program.module!))

export function block(strings: readonly string[]): StringBlock {
  let text = ""
  for (const string of strings) text += `${string}\0`
  return { bytes: encoder.encode(text), count: strings.length }
}
export function environment(env: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(env).map(([name, value]) => `${name}=${value}`)
}

/** A program that is read from the file which its process has open for that. */
export interface ProgramFile {
  readonly handle: number
  readonly bytes: Uint8Array
  /** So much is there. */
  at: number
}

export abstract class Host implements Lifecycle {
  readonly counters: Counters = {
    forks: 0,
    splits: 0,
    execs: 0,
    suspends: 0,
    turns: 0,
    sent: 0,
    moved: 0,
    taken: 0,
    takenMs: 0,
    takenMostMs: 0,
    starved: 0,
    threads: 0,
    unforeseen: 0,
  }
  readonly calls: CombinedCalls
  readonly slots: Slots
  readonly shared: SharedImages
  private readonly budget: MemoryBudget
  readonly meteredCalls: number
  protected readonly tasks = new Map<number, Task>()
  /** Those of the system image, by number. */
  protected readonly programs = new Map<number, Program>()
  /** Those in files that users made, by the file and its version. The newest is last. */
  private readonly others = new Map<string, Program>()
  protected readonly spread: Spread
  private readonly stat = newStat()
  protected abstract readonly placement: Placement<Task>
  protected abstract readonly entrance: Entrance | undefined

  constructor(
    readonly kernel: Kernel,
    readonly files: Files,
    readonly image: SystemImage,
    protected readonly options: HostOptions,
  ) {
    this.meteredCalls = options.meteredCalls ?? 256
    this.spread = options.spread ?? Spread.BUSY
    this.budget = new MemoryBudget(kernel, options.memory)
    this.slots = new Slots(
      options.kept,
      options.checked ? (program) => this.untouched(program) : undefined,
      (pages) => kernel.countMemory(-pages),
    )
    this.shared = new SharedImages(kernel, options.mostPages ?? MOST_PAGES, (known) =>
      options.shareMemory?.(known),
    )
    kernel.onStarving = () => this.slots.makeRoom()
    files.questions.tell = options.want
    engine.doing = (what) => kernel.doing(what)
    spareMemory.counts = (pages) => kernel.countMemory(pages)
    const calls = new CombinedCalls(
      kernel,
      files,
      image,
      this,
      options.stepped ? stepped : undefined,
    )
    this.calls = options.trace ? traced(calls, kernel.worker, options.trace) : calls
    this.calls.proc.refresh = (slot) => {
      const p = this.tasks.get(slot)
      if (p) this.cpuTime(p, false)
    }
  }

  abstract tick(p: Task): number
  /** Run `image` until it ends, forks, execs or waits, and whatever comes after it. */
  protected abstract enter(image: Image): void
  /** Whether another program than `p` computes here and wants to go on. */
  protected abstract isCrowded(p: Task): boolean
  /** No Worker was free for a process that was to go to another one. */
  protected abstract missed(): void
  /** Something came that a process or thread in the queue may have waited for. Take it, if this Worker has time. */
  protected abstract askJobs(): void
  /** Let those that wait for `image` go on elsewhere. False when one cannot, because its child borrowed its memory. */
  protected abstract alone(image: Image): boolean

  // Programs

  /** Another Worker compiled a program. */
  learn(compiled: Compiled): void {
    const program = this.programOf(compiled.id)
    if (!program.module) {
      this.ready(program, compiled)
      this.askJobs()
    } else if (compiled.companions) this.canFork(program, compiled.companions)
  }
  /** Another Worker, or the page, made a shared memory. */
  learnMemory(known: KnownMemory): void {
    this.shared.learn(known)
    this.askJobs()
  }
  programOf(id: number): Program {
    let program = this.programs.get(id)
    if (!program) this.programs.set(id, (program = new Program(this.image.entries[id]!.name, id)))
    return program
  }
  private programIn(key: string): Program {
    const known = this.others.get(key)
    if (known) return known.same ?? known
    const program = new Program(key, NONE)
    this.others.set(key, program)
    const [oldest] = this.others
    if (oldest && this.others.size > MOST_OTHERS && isSettled(oldest[1]))
      this.others.delete(oldest[0])
    return program
  }
  /** What to compile for a file with these bytes. A copy of a program of the image is that program, which needs no check. */
  private known(program: Program, bytes: Uint8Array): Program {
    const index = program.id === NONE ? this.image.indexOf(bytes) : NONE
    if (index === NONE) return program
    program.same = this.programOf(index)
    return program.same
  }
  private ready(program: Program, compiled: Compiled): void {
    adopt(program, compiled)
    if (program.id !== NONE) this.kernel.addModule(program.id, Job.Exec)
    if (compiled.companions) this.canFork(program, compiled.companions)
    this.wakeWaiting(program)
  }
  private wakeWaiting(program: Program): void {
    for (const slot of program.waiting.splice(0)) this.kernel.wakeProcess(slot)
  }
  /**
   * The program in the file that `this.stat` describes. Its contents may have been replaced under the same number, and
   * with the same date: `cp -p` and `tar` set that. No program can set when the contents changed.
   */
  private find(): Program {
    const program = this.inImage()
    return program === NONE ? this.programIn(this.contentsKey()) : this.programOf(program)
  }
  /** The program of the system image that is the file in `this.stat`, or `NONE`. */
  private inImage(): number {
    const { type, aux, source } = this.stat
    return type === FileType.FILE && aux !== 0 ? this.image.find(source) : NONE
  }
  private contentsKey(): string {
    const { row, times } = this.stat
    return `${this.files.identityOf(row)}:${nsAt(times, Time.CONTENTS)}`
  }
  /** A program of the system image, compiled. */
  protected async programAt(path: string): Promise<Program> {
    const { files } = this
    const stat = newStat()
    const errno = await files.patient(() => {
      files.actFor(0, 0)
      return files.stat(ROOT_INO, path, true, stat)
    })
    const program = errno === 0 ? await this.programOfFile(path, stat) : NONE
    if (program === NONE) throw new Error(`no program ${path}: ${errno}`)
    return this.programFor(this.image.entries[program]!.name)
  }
  /** The program of the image that this file is, also when main's kernel has brought its contents into the volume. */
  private async programOfFile(path: string, { type, aux, source, size }: Stat): Promise<number> {
    if (type !== FileType.FILE) return NONE
    return aux !== 0
      ? this.image.find(source)
      : this.image.indexOf(await this.files.get(path, size))
  }
  /** The same by its name in the image. */
  async programFor(name: string): Promise<Program> {
    await this.preload(name)
    return this.programOf(this.image.entries.findIndex((entry) => entry.name === name))
  }
  /** `p` goes on when what is under way for `program` is done. */
  protected waitFor(p: Task, program: Program): number {
    program.waiting.push(p.slot)
    p.awaited = program
    return this.kernel.blockUntil(p.slot)
  }
  /** It has ended. When nobody else waits for the program, what is under way for it may never come to an end, so the next one begins anew. */
  private waitNoMore({ slot, awaited }: Task): void {
    if (!awaited?.work || !awaited.waiting.includes(slot)) return
    awaited.waiting = awaited.waiting.filter((other) => other !== slot)
    if (awaited.waiting.length > 0) return
    awaited.work.abort()
    awaited.work = undefined
  }
  /** Does something for a program without waiting for it, one thing at a time, and wakes its `waiting` processes afterwards. */
  private async workOn<Made>(
    program: Program,
    make: (signal: AbortSignal) => Promise<Made>,
    use: (made: Made) => void,
    fail: (error: unknown) => void,
  ): Promise<void> {
    if (program.work) return
    const work = new AbortController()
    program.work = work
    try {
      const made = await make(work.signal)
      if (program.work === work) use(made)
    } catch (error) {
      if (program.work === work) fail(error)
    }
    if (program.work !== work) return
    program.work = undefined
    this.wakeWaiting(program)
  }
  /** Compile without waiting for it. */
  protected load(program: Program, bytes: Uint8Array): void {
    const source = bytes.slice()
    void this.workOn(
      program,
      (signal) => this.options.compile(program.id, source, this.options.checked, signal),
      (compiled) => this.compiled(program, compiled),
      (error) => this.refuse(program, error),
    ).then(() => this.prepareFork(program))
  }
  /** Not when the program is wrong but when there was no memory or no Worker for it, it may work the next time. */
  private refuse(program: Program, error: unknown): void {
    this.options.diagnostic?.(`cannot compile ${program.name}: ${String(error)}\n`)
    program.failure = error instanceof WebAssembly.CompileError ? ENOEXEC : ENOMEM
  }
  /** Tells why a program cannot run. */
  private failureOf(program: Program): number {
    const { failure } = program
    if (failure !== ENOEXEC) program.failure = 0
    return failure
  }
  private compiled(program: Program, compiled: Compiled): void {
    if (program.module) return
    this.ready(program, compiled)
    if (program.id !== NONE) this.options.share?.(compiled)
  }
  /** Compile while this Worker waits for it. */
  protected loadNow(program: Program, bytes: Uint8Array): void {
    try {
      this.compiled(
        program,
        compileNow(program.id, bytes.slice(), this.options.admit, this.options.checked),
      )
      this.prepareFork(program)
    } catch (error) {
      this.refuse(program, error)
    }
  }
  /** What its forks need is there already when it is small. */
  private prepareFork(program: Program): void {
    if (program.module && program.companions.length === 0 && forkInside(program.module))
      this.loadCompanion(program)
  }
  /** Compile a program of the system image before anybody asks for it. */
  preload(name: string): Promise<void> {
    const id = this.image.entries.findIndex((entry) => entry.name === name)
    const program = this.programOf(id)
    if (program.module) return Promise.resolve()
    this.load(program, this.image.bytesOf(id))
    return new Promise((resolve) => {
      const look = (): void =>
        void (program.module || !program.work ? resolve() : setTimeout(look, 1))
      look()
    })
  }
  /** Whether to give a program that is not compiled here to a Worker that has it. */
  protected startsElsewhere(_program: Program): boolean {
    return false
  }
  /** `BLOCK` while the program is compiled, for a host whose programs can suspend. */
  protected abstract await(p: Task, program: Program, bytes: () => Uint8Array): number

  /** Instances that nobody runs, to compare others with. */
  private readonly references = new Map<Program, Image>()
  private untouched(program: Program): Image {
    let image = this.references.get(program)
    if (!image) this.references.set(program, (image = this.make(program)))
    return image
  }
  /** An instance that no slot knows. For measurements. */
  untracked(program: Program): Image {
    return this.make(program)
  }
  private make(program: Program): Image {
    return instantiate(
      program,
      makePlace(program, this.calls, this.placement),
      this.entrance,
      (image, missing) => this.budget.grow(image, missing),
    )
  }
  /** Bind an image to a process and make its signal handlers callable. */
  protected occupy(image: Image, p: Task): void {
    const { seat, guest } = image.place
    seat.proc = p
    p.isWatched = guest.isShared
    p.image = image
    if (seat.dispatch) return
    const dispatch = image.exports.__waffle_signal_dispatch
    if (dispatch) seat.dispatch = this.dispatcher(image, dispatch)
  }
  protected abstract dispatcher(
    image: Image,
    dispatch: () => number,
  ): () => number | Promise<number>

  private made(program: Program): Image {
    this.slots.counts.made++
    const image = this.budget.made(program.first.pages, () => this.make(program))
    const { first } = program
    // It has not run yet, so its memory is what every later run must find.
    if (first.bytes.length < first.length)
      program.first = {
        ...first,
        bytes: image.place.guest.bytes.slice(first.from, first.from + first.length),
      }
    return image
  }
  /** An instance for `program` in process `p` with room for `pages`, or undefined when the engine has none. */
  protected instance(program: Program, p: Task, pages = 0): Image | undefined {
    for (let tries = 0; ; tries++) {
      try {
        if (program.shared) return this.sharedInstance(program, p, pages)
        const image = this.slots.take(program) ?? this.made(program)
        if (this.budget.fit(image, pages)) return image
        this.slots.give(image)
        throw new RangeError("no memory left")
      } catch (error) {
        if (error instanceof RangeError && tries < ROOM_TRIES) {
          this.counters.starved++
          this.slots.makeRoom()
          this.kernel.starve(ROOM_WAIT_MS)
          continue
        }
        this.options.diagnostic?.(`no instance of ${program.name}: ${String(error)}\n`)
        return undefined
      }
    }
  }
  /** The first instance of a process on a shared memory. With `pages` the caller puts a program into it. */
  private sharedInstance(program: Program, p: Task, pages: number): Image {
    const memory = this.shared.memoryFor(program, p.home)
    const size = Math.max(pages, program.first.pages)
    // The program may say how large its memory is at least, and the engine compares.
    grow(memory.memory, size)
    const image = this.threadImage(program, memory)
    image.exports.__waffle_clear(0, memory.size.value * PAGE)
    memory.size.value = size
    if (pages === 0) fillMemory(image)
    return image
  }
  private threadImage(program: Program, memory: SharedMemory): Image {
    const kept = this.shared.take(program, memory.number)
    if (kept) return kept
    this.shared.counts.made++
    return instantiate(
      program,
      makePlace(program, this.calls, this.placement),
      this.entrance,
      memory,
    )
  }
  protected launch(p: Task): Image | undefined {
    const program = p.next!
    p.next = undefined
    const image = this.instance(program, p)
    if (!image) {
      p.over = signaled(Signal.KILL)
      this.finish(p)
      return undefined
    }
    image.start = image.main
    this.occupy(image, p)
    if (program.asksInherited) p.inherited = this.openIn(p.home)
    return image
  }
  private openIn(slot: number): number[] {
    const words = Array.from({ length: this.kernel.fdHigh(slot) }, (_, fd) =>
      this.kernel.fdWord(slot, fd),
    )
    return words.flatMap((word, fd) => (word && !(word & FD_PREOPEN) ? [fd] : []))
  }

  // Threads

  spawnThread(p: Task, argument: number): number {
    const { image } = p
    // Other Workers know a program by its number in the system image.
    if (!image || image.number === NONE || image.program.id === NONE || !this.alone(image))
      return -EAGAIN
    p.threaded = true
    this.kernel.setRunning(p.slot, true)
    const thread = this.kernel.spawnThread(p.slot, image.program.id, argument)
    if (this.kernel.queued > 0) this.missed()
    return thread
  }
  /** Says that a thread waits, so that another one may copy their memory. */
  protected standStill(p: Task): void {
    const { kernel } = this
    const seen = kernel.parkedAt
    kernel.setRunning(p.slot, false)
    if (kernel.mustHold(p.home)) kernel.tellHolder(p.home)
    kernel.parkedAt = seen
  }
  /**
   * Says that the thread runs, and then looks whether it may. Who holds the threads does it the other way around, so
   * one of the two always sees the other.
   */
  protected mayRun(p: Task): boolean {
    const { kernel } = this
    kernel.setRunning(p.slot, true)
    kernel.blockUntil(p.slot)
    if (!kernel.mustHold(p.home) || this.calls.gone(p)) return true
    this.standStill(p)
    return false
  }
  /** Makes all other threads of `p` stand still. Yields whenever `p` has to wait for a wake. It ends early when `p` is gone. */
  protected *holdOthers(p: Task): Generator<undefined, void> {
    const { kernel } = this
    // Another one holds them, this one too.
    while (!kernel.holdThreads(p.slot)) {
      while (!this.mayRun(p)) yield
      if (this.calls.gone(p)) return
    }
    while (!kernel.areHeld(p.slot) && !this.calls.gone(p)) yield
  }
  cpuTime(p: Task, all: boolean): number {
    this.stopClock(p)
    return this.kernel.timeOf(p.slot, all) / TIME_UNITS
  }
  protected startClock(p: Task): void {
    p.since = performance.now()
  }
  protected stopClock(p: Task): void {
    const now = performance.now()
    const more = now - p.since
    p.ran += more
    p.since = now
    this.kernel.countRun(more)
    this.kernel.setTime(p.slot, Math.floor(p.ran * TIME_UNITS))
    if (p.image) this.kernel.setPages(p.home, pagesOf(p.image))
  }
  private startThread(
    p: Task,
    program: Program,
    { from, arena, value }: JobRequest,
  ): Image | undefined {
    this.kernel.finishJob(p.slot)
    this.counters.threads++
    p.threaded = true
    p.entry = { number: arena, argument: value }
    try {
      if (!this.calls.gone(p))
        return this.beginThread(p, this.threadImage(program, this.shared.get(from)), p.entry)
      p.over = this.kernel.exitOf(p.slot)
    } catch (error) {
      this.options.diagnostic?.(`no thread of ${program.name}: ${String(error)}\n`)
      p.over = signaled(Signal.KILL)
    }
    this.finish(p)
    return undefined
  }
  private beginThread(p: Task, image: Image, { number, argument }: ThreadEntry): Image {
    const run = image.exports.wasi_thread_start!
    image.start = this.entrance
      ? this.entrance.thread(run, number, argument)
      : () => run(number, argument)
    this.occupy(image, p)
    return image
  }
  /** Its program runs no more in the memory that `p` has. The process that lent it gets it back. */
  private returnMemory(image: Image, p: Task): void {
    if (image.number === NONE) return
    const lender = image.lenders.at(-1)
    if (lender) this.kernel.passMemory(p.home, lender.proc.home)
    else this.kernel.releaseMemory(p.slot)
  }

  // What a program did when it left its instance

  /** The status it ended with, when it did. `error` is what it threw, or undefined when it returned. */
  protected outcome(image: Image, error: unknown): void {
    const p = image.place.seat.proc
    // A stack that ran out may have left a call in the middle.
    this.files.waiter = -1
    if (error !== undefined && error !== LEAVE) image.spoiled = true
    this.conclude(p, error)
  }
  protected conclude(p: Task, error: unknown): void {
    if (p.over !== undefined || p.next || p.moved) return
    const told = this.toldStatus(p)
    if (told !== undefined) p.over = told
    else if (error === undefined) p.over = p.slot === p.home ? exited(0) : THREAD_OVER
    else p.over = this.fault(p, error)
  }
  /** How it ends, when a signal or another thread has told it to. */
  private toldStatus({ slot }: Task): number | undefined {
    const why = this.kernel.proc(slot, P.Kill)
    if (why === 0) return undefined
    return why === LEAVING ? this.kernel.exitOf(slot) : signaled(why)
  }
  private fault(p: Task, error: unknown): number {
    if (error === LEAVE) return signaled(Signal.KILL)
    this.options.diagnostic?.(`process ${p.pid}: ${String(error)}\n`)
    const overflow = error instanceof RangeError || (error as Error)?.name === "InternalError"
    return overflow ? signaled(Signal.SEGV) : exited(FAULT_STATUS)
  }
  /** The process is over and its instance is free. Now its parent may learn it, and start the next one. */
  protected finish(p: Task): void {
    if (p.preparing) this.giveUp(p, p.preparing)
    if (p.awaited) this.waitNoMore(p)
    this.tasks.delete(p.slot)
    this.kernel.setLoad(this.tasks.size)
    this.kernel.end(p.slot, p.over!)
  }
  /**
   * The process left its instance. Tell the tables, and say which process gets the instance back.
   * Without one the instance is free.
   */
  protected vacate(image: Image): { readonly p: Task; readonly lender: Snapshot | undefined } {
    const { seat } = image.place
    const p = seat.proc
    clearSeat(seat)
    if (!p.moved) this.stopClock(p)
    p.image = undefined
    if (p.over !== undefined && image.lenders.length > 0) this.returnMemory(image, p)
    const lender = this.nextLender(image.lenders)
    if (p.over !== undefined && p.over !== THREAD_OVER && wasSignaled(p.over)) image.spoiled = true
    if (!lender) this.putAway(image)
    if (p.over !== undefined) this.finish(p)
    else if (p.moved) this.forgetTask(p)
    return { p, lender }
  }
  protected forgetTask(p: Task): void {
    this.tasks.delete(p.slot)
    this.kernel.setLoad(this.tasks.size)
  }
  protected nextLender(lenders: Snapshot[]): Snapshot | undefined {
    for (;;) {
      const lender = lenders.pop()
      if (!lender || !this.calls.gone(lender.proc)) return lender
      const next = lenders.at(-1)
      if (next) this.kernel.passMemory(lender.proc.home, next.proc.home)
      this.bury(lender)
    }
  }
  /** Take away the processes that do not have to wait until the one in `image` has left it. `vfork` parents do. */
  protected free({ lenders }: Image): Snapshot[] {
    return lenders.splice(0, lenders.findLastIndex(({ shared }) => !shared) + 1)
  }
  /** It was killed while its child had its instance. */
  protected bury(lender: Snapshot): void {
    this.release(lender)
    lender.proc.over ??= this.toldStatus(lender.proc) ?? signaled(Signal.KILL)
    this.finish(lender.proc)
  }
  /** What was saved is not needed any more. */
  protected release(snapshot: Snapshot): void {
    this.kernel.countMemory(-heldBy(snapshot))
    forget(snapshot)
  }
  // Fork

  forkReserve(p: Task): number {
    if (this.kernel.isFull) return -EAGAIN
    const image = p.image!
    const { program } = image
    // Its stack is not under this call any more when the call is made again after a wait.
    if (!program.isWhole) p.callers ??= this.lookAtStack(image)
    const waits =
      this.coversCallers(program, p) || program.companionFailed
        ? 0
        : this.awaitCompanion(p, program)
    if (waits !== 0) return waits
    const isCovered = this.coversCallers(program, p)
    p.callers = undefined
    if (!isCovered) {
      // The next fork tries again.
      program.companionFailed = false
      return -EAGAIN
    }
    if (!p.borrowed && !this.budget.hasRoom(pagesOf(image))) return -ENOMEM
    makeForkable(image)
    return 0
  }
  /** That takes about as long as a fork itself. So a program that forks often gets all copies, and nobody waits for them. */
  private lookAtStack(image: Image): { readonly functions: Callers } {
    const { program } = image
    if (++program.looks % MANY_LOOKS === 0) this.loadCompanion(program)
    return { functions: callersNow(rootsOf(image)) }
  }
  /** Whether a process of `program` can go on after the fork that `p` asks for. */
  private coversCallers(program: Program, { callers }: Task): boolean {
    if (program.companions.length === 0) return false
    if (program.isWhole || this.options.foresees === false) return true
    return mapOf(program).covers(callers?.functions, program.copies)
  }
  /** The same for the stack that `image` has saved. It gets the copies that have come since it asked to fork. */
  protected lacksCopies(image: Image): boolean {
    const { program, place } = image
    makeForkable(image)
    return (
      !program.isWhole &&
      !mapOf(program).coversSaved(place.guest.bytes, arenaOf(image), program.copies)
    )
  }
  willFork({ image }: Task): void {
    const { program } = image!
    if (program.fork && program.companions.length === 0 && !program.companionFailed)
      this.loadCompanion(program)
  }
  /** `BLOCK` while the program's companion is made, for a host whose programs can suspend. */
  protected abstract awaitCompanion(p: Task, program: Program): number
  protected loadCompanion(program: Program): void {
    const file = program.companions.length
    void this.workOn(
      program,
      (signal) => this.options.companion(this.sourceOf(program), program.module!, file, signal),
      (companion) => this.madeCompanion(program, companion, file),
      (error) => this.noCompanion(program, error),
    )
  }
  /** Only programs of the system image can fork. */
  protected sourceOf({ id }: Program): Uint8Array<ArrayBuffer> {
    return this.image.bytesOf(id).slice()
  }
  protected madeCompanion(program: Program, companion: WebAssembly.Module, file: number): void {
    if (!isMadeFor(program.module!, companion))
      throw new Error("the copies of its functions are from another build")
    // Another Worker may have been faster.
    if (program.companions.length > file) return
    this.canFork(program, program.companions.concat(companion))
    const { id, module, first, again, shared, long, fork, companions } = program
    if (id !== NONE)
      this.options.share?.({ id, module: module!, first, again, shared, long, fork, companions })
  }
  protected noCompanion(program: Program, error: unknown): void {
    this.options.diagnostic?.(`${program.name} cannot fork: ${String(error)}\n`)
    program.companionFailed = !program.isWhole && program.waiting.length > 0
  }
  private canFork(program: Program, companions: readonly WebAssembly.Module[]): void {
    if (companions.length <= program.companions.length) return
    program.companions = companions
    if (!program.isWhole) program.copies = new Set(companions.flatMap(copiesIn))
    if (program.id === NONE) return
    this.kernel.addModule(program.id, Job.Resume)
    if (program.isWhole) this.kernel.addModule(program.id, Job.ResumeWhole)
  }
  /**
   * The program unwound for `fork`. The child goes on in this instance, and the parent waits for it. In a crowded Worker
   * the child leaves instead, and the parent goes on.
   */
  protected lend(image: Image): void {
    this.counters.forks++
    const parent = image.place.seat.proc
    const saved = save(image, parent, parent.borrowed)
    this.kernel.countMemory(heldBy(saved))
    const slot = this.kernel.fork(parent.slot)
    parent.borrowed = false
    if (slot < 0) {
      parent.forkResult = slot
      rewind(image, saved.arena, parent.entry, this.entrance)
      this.release(saved)
      return
    }
    const { program } = image
    const child = this.child(parent, slot)
    parent.forkResult = child.pid
    if (
      !saved.shared &&
      this.mayQueue(parent, program, resumeJob(program)) &&
      this.sendCaptured(program, { ...saved, proc: child }, true)
    )
      return rewind(image, saved.arena, parent.entry, this.entrance)
    if (image.number !== NONE) this.kernel.passMemory(parent.home, slot)
    parent.image = undefined
    parent.lentIn = this.counters.turns
    image.lenders.push(saved)
    this.occupy(image, child)
    rewind(image, saved.arena, child.entry, this.entrance)
  }
  /**
   * The same for a program whose other threads go on, and are held until this is done. The child gets a memory of its
   * own at once. Answers its instance, or undefined when there is no room.
   */
  protected copyApart(image: Image, parent: Task): Image | undefined {
    this.counters.forks++
    const slot = this.kernel.fork(parent.slot)
    parent.forkResult = -EAGAIN
    if (slot < 0) return undefined
    const child = this.child(parent, slot)
    const pages = pagesOf(image)
    const copy = this.second(image.program, child, pages)
    if (!copy) {
      child.over = signaled(Signal.KILL)
      this.kernel.forgetChild(slot)
      this.finish(child)
      return undefined
    }
    copyMemory(image, copy, pages)
    this.occupy(copy, child)
    rewind(copy, arenaOf(image), child.entry, this.entrance)
    parent.forkResult = child.pid
    return copy
  }
  protected child(parent: Task, slot: number): Task {
    const child = this.adoptTask(slot)
    child.argv = parent.argv
    child.environ = parent.environ
    child.entry = parent.entry
    for (const [which, limit] of parent.limits) child.limits.set(which, limit)
    return child
  }
  protected adoptTask(slot: number): Task {
    const { kernel } = this
    const home = kernel.proc(slot, P.Home)
    const task = new Task(slot, kernel.proc(home, P.Pid), home, kernel.proc(slot, P.Thread))
    task.ran = kernel.proc(slot, P.Cpu) / TIME_UNITS
    this.startClock(task)
    this.tasks.set(slot, task)
    this.files.greet(slot)
    this.kernel.setLoad(this.tasks.size)
    return task
  }
  /** An instance for a program that forked, which had `pages`. */
  protected second(program: Program, p: Task, pages: number): Image | undefined {
    const image = this.instance(program, p, pages)
    if (image) makeForkable(image)
    return image
  }
  /** An instance on a memory that already has what the process needs. */
  private onMemory(program: Program, memory: number): Image | undefined {
    try {
      const image = this.threadImage(program, this.shared.get(memory))
      makeForkable(image)
      return image
    } catch (error) {
      this.options.diagnostic?.(`no instance of ${program.name}: ${String(error)}\n`)
      return undefined
    }
  }
  /** Give the instance back to the nearest process that waits for it. One whose own functions break down there is over. */
  protected giveBack(image: Image, first: Snapshot): Image | undefined {
    for (
      let lender: Snapshot | undefined = first;
      lender;
      lender = this.nextLender(image.lenders)
    ) {
      try {
        return this.resume(image, lender)
      } catch (error) {
        if (error instanceof Condemned) throw error
        this.outcome(image, error)
        clearSeat(image.place.seat)
        lender.proc.image = undefined
        if (image.lenders.length > 0) this.returnMemory(image, lender.proc)
        this.finish(lender.proc)
      }
    }
    this.putAway(image)
    return undefined
  }
  /** Nobody runs in it, or waits for it. */
  private putAway(image: Image): void {
    const kept = image.number === NONE ? this.slots : this.shared
    kept.give(image)
  }
  /** A `vfork` parent with a copy of the memory that it shared with its child. */
  protected detached(image: Image, lender: Snapshot): Snapshot {
    const all = whole(image, lender)
    this.kernel.countMemory(heldBy(all) - heldBy(lender))
    return all
  }
  /** Put a saved process back into an instance. */
  protected resume(image: Image, snapshot: Snapshot): Image {
    this.occupy(image, snapshot.proc)
    try {
      restore(image, snapshot)
      rewind(image, snapshot.arena, snapshot.proc.entry, this.entrance)
    } finally {
      this.release(snapshot)
    }
    return image
  }

  // Exec

  exec(p: Task, request: ExecRequest, scripts = 0, name = request.executable): number {
    const { stat } = this
    const errno = this.lookUp(p, request.executable)
    if (errno < 0) return errno
    if (!this.files.mayRun(stat.row)) return -EACCES
    const comes = this.whole(p)
    if (comes < 0) return comes
    const known = this.inImage()
    const image = known === NONE ? undefined : this.image.bytesOf(known)
    const head = image ?? this.contents(p, request.executable, SCRIPT_LINE)
    if (typeof head === "number") return head
    if (!isWasm(head)) return this.script(p, head, request, scripts, name)
    let program = this.find()
    if (!program.module && !this.startsElsewhere(program)) {
      if (program.failure) return -this.failureOf(program)
      const whole = image ?? this.contents(p, request.executable, stat.size)
      if (typeof whole === "number") return whole
      program = this.known(program, whole)
      const waits = program.module ? 0 : this.await(this.calls.caller ?? p, program, () => whole)
      if (waits !== 0) return waits
      if (program.failure) return -this.failureOf(program)
    }
    if (this.kernel.hasThreads(p.slot) || this.mustLeave(p, program))
      return this.startApart(p, program, request, name)
    this.counters.execs++
    p.argv = request.argv
    p.environ = request.environ
    this.kernel.prepareExec(p.slot)
    this.kernel.commands.runs(
      p.slot,
      this.absolute(p, request.executable),
      request.argv.bytes,
      name,
    )
    p.entry = undefined
    p.threaded = false
    if (p.image) this.returnMemory(p.image, p)
    if (program.id === NONE || !this.goesAway(p) || !this.send(p, program)) p.next = program
    return GONE
  }
  /** Its links are not followed. Whoever asks for the name does that. */
  private absolute(p: Task, path: string): string {
    return path.charCodeAt(0) === 47 ? path : `${this.calls.getcwd(p)}/${path}`
  }
  /** The file at `path`, in `this.stat`. `BLOCK` while its name may still come. */
  private lookUp(p: Task, path: string): number {
    const { calls, files } = this
    calls.mayWait(p)
    return files.waited(files.stat(this.dirOf(p, path), path, true, this.stat))
  }
  /** `BLOCK` while the contents of the file in `this.stat` are still to come. 0 when they are there. */
  private whole(p: Task): number {
    const { calls, files, stat } = this
    if (stat.type !== FileType.FILE || stat.aux === 0 || this.inImage() !== NONE) return 0
    calls.mayWait(p)
    return files.waited(calls.bringContents(stat.row))
  }
  /** Whether `program` cannot start in this Worker. */
  protected mustLeave(_p: Task, program: Program): boolean {
    return this.hasLane(program) || !program.module
  }
  /** Let another Worker start `program`, because this one can't, or because the other threads of `p` have to leave theirs first. */
  private startApart(
    p: Task,
    program: Program,
    { executable, argv, environ }: ExecRequest,
    name: string,
  ): number {
    const { calls, files, kernel } = this
    // Whatever can fail comes before the old program is gone. Another Worker reads a program from its file.
    calls.mayWait(p)
    const opened = files.waited(
      program.id === NONE ? calls.openProgram(p.slot, this.dirOf(p, executable), executable) : 0,
    )
    if (opened < 0) return opened
    // Until the process has the file and these, they belong to the thread that asks, and end with its Worker.
    const job = this.request(p, p.slot, program, START, pack(argv, environ))
    if (!job) {
      kernel.releaseFiles(p.slot)
      return -ENOMEM
    }
    this.counters.execs++
    const path = this.absolute(p, executable)
    const runs = (): void => kernel.commands.runs(p.home, path, argv.bytes, name)
    if (kernel.hasThreads(p.slot)) {
      kernel.replace(p.slot, job, this.onlyIn(program), runs)
      return GONE
    }
    runs()
    kernel.prepareExec(p.slot)
    if (p.image) this.returnMemory(p.image, p)
    this.giveAway(p, program, job)
    return GONE
  }
  /** The one Worker that can start `program`, or `NONE` for any that has its module. */
  private onlyIn(program: Program): number {
    return this.hasLane(program) ? this.kernel.bell!.worker : NONE
  }
  private giveAway(p: Task, program: Program, job: JobRequest): void {
    const { kernel } = this
    const only = this.onlyIn(program)
    this.stopClock(p)
    if (only === NONE) kernel.dispatchJob(p.slot, job, true)
    else kernel.giveJob(p.slot, only, job)
    if (kernel.queued > 0) this.missed()
    p.moved = true
    this.counters.sent++
  }
  /** Another Worker starts the program of the system image that `p` begins with. False when there is no room for its arguments. */
  protected startElsewhere(p: Task, program: Program): boolean {
    const job = this.request(p, p.slot, program, START, pack(p.argv, p.environ))
    if (job) this.giveAway(p, program, job)
    return p.moved
  }
  /** Whether a program runs in a Worker without the tables and asks over a lane, because it runs JavaScript there. */
  private hasLane({ id }: Program): boolean {
    return (
      this.kernel.bell !== undefined &&
      id !== NONE &&
      (this.options.lanes ?? []).includes(this.image.entries[id]!.name)
    )
  }
  private dirOf(p: Task, path: string): number {
    this.calls.actFor(p.home)
    if (path.charCodeAt(0) === 47) return ROOT_INO
    return this.files.inoOf(this.kernel.fileWord(this.kernel.proc(p.home, P.Cwd) - 1, F.Object))
  }
  /** The first `length` bytes of the file in `this.stat`, or all when there are fewer. `BLOCK` while the disk brings them. What is there already is kept. */
  private contents(p: Task, path: string, length: number): Uint8Array | number {
    const { calls, files } = this
    const asker = calls.caller ?? p
    const key = this.contentsKey()
    const known = asker.reading?.key === key ? asker.reading : undefined
    if (known && known.at >= length) return known.bytes.subarray(0, length)
    calls.mayWait(p)
    // Whoever may execute it needs no right to read it.
    const handle = files.waited(files.open(this.dirOf(p, path), path, OpenFlag.PATH, 0))
    if (handle < 0) return handle
    const reading =
      known?.bytes.length === length ? known : { key, bytes: new Uint8Array(length), at: 0 }
    const n = this.readOn(p, handle, reading)
    files.close(handle)
    asker.reading = n === BLOCK ? reading : undefined
    return n < 0 ? n : reading.bytes.subarray(0, reading.at)
  }
  /** 0 at the end, or why it did not get there. */
  private readOn(p: Task, handle: number, reading: Reading): number {
    const { calls, files } = this
    for (let n = 1; n > 0 && reading.at < reading.bytes.length; reading.at += n) {
      calls.mayWait(p)
      n = files.waited(
        files.readAt(
          handle,
          reading.bytes.subarray(reading.at, reading.at + READ_BYTES),
          reading.at,
        ),
      )
      if (n < 0) return n
    }
    return 0
  }
  private script(
    p: Task,
    head: Uint8Array,
    { executable, argv, environ }: ExecRequest,
    scripts: number,
    name: string,
  ): number {
    const names = interpreterOf(head.subarray(0, SCRIPT_LINE))
    if (!names) return -ENOEXEC
    if (scripts === MAX_SCRIPTS) return -ELOOP
    return this.exec(
      p,
      {
        executable: names[0]!,
        argv: interpreterArguments(names.concat(executable), argv),
        environ,
      },
      scripts + 1,
      name,
    )
  }
  /** Whether a program that is about to start should do so in another Worker. */
  protected goesAway(p: Task): boolean {
    if (this.spread === Spread.NONE) return false
    return (
      this.isCrowded(p) ||
      (this.spread !== Spread.CROWDED && this.kernel.isBackground(p.slot)) ||
      (this.spread === Spread.STAGES && this.isStage(p))
    )
  }
  /** Whether a process that is about to start or was just forked should wait for another Worker instead of sharing this one. */
  private mayQueue(p: Task, program: Program, kind: Job): boolean {
    if (this.spread === Spread.NONE || !this.isCrowded(p)) return false
    // Of a process that was just forked nobody knows yet whether it is in the background.
    if (kind === Job.Exec && this.comesFirst(p)) return false
    return this.kernel.isWorthLeaving(program.id, kind)
  }
  /**
   * Whether somebody waits for `p`, while all others here compute in the background. It starts at once then: most
   * commands are over long before another Worker would be there.
   */
  protected abstract comesFirst(p: Task): boolean
  /** Its input or output is a pipe that its parent does not have there. */
  private isStage(p: Task): boolean {
    const parent = this.kernel.proc(p.slot, P.Parent)
    return parent >= 0 && (this.pipedApart(p.slot, parent, 0) || this.pipedApart(p.slot, parent, 1))
  }
  private pipedApart(slot: number, parent: number, fd: number): boolean {
    const { kernel } = this
    const file = kernel.file(slot, fd)
    if (file < 0 || file === kernel.file(parent, fd)) return false
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    return kind === FileKind.PipeRead || kind === FileKind.PipeWrite
  }
  /** Let another Worker start the program of `p`. False when it stays here. */
  private send(p: Task, program: Program): boolean {
    // Afterwards its row may only be written where it is then.
    this.stopClock(p)
    p.moved = this.handOver(
      p,
      program,
      this.mayQueue(p, program, Job.Exec),
      START,
      pack(p.argv, p.environ),
    )
    if (p.moved) this.counters.sent++
    return p.moved
  }
  /** Let another Worker go on with a captured process. False when none is idle and it may not `queue`. */
  protected sendCaptured(program: Program, snapshot: Snapshot, queue: boolean): boolean {
    const { proc: p, bytes, ranges, arena } = snapshot
    const { from, end } = ranges[0]!
    if (
      !this.handOver(
        p,
        program,
        queue,
        { kind: resumeJob(program), value: p.forkResult, arena, from },
        bytes.subarray(0, end - from),
      )
    )
      return false
    this.counters.moved++
    this.forgetTask(p)
    this.release(snapshot)
    return true
  }
  /**
   * Let another Worker go on with the child of a program with threads, which has `memory` already. The data area is too
   * small for all that such a program has.
   */
  protected sendWithMemory(program: Program, child: Task, arena: number): boolean {
    return this.sendCaptured(
      program,
      {
        proc: child,
        bytes: new Uint8Array(0),
        ranges: [{ from: 0, end: 0 }],
        pages: 0,
        arena,
        shared: false,
      },
      true,
    )
  }
  private handOver(
    p: Task,
    program: Program,
    queue: boolean,
    job: JobKind,
    payload: Uint8Array,
  ): boolean {
    const { kernel } = this
    if (!queue && !kernel.hasIdleWorker(program.id, job.kind)) {
      this.missed()
      return false
    }
    const request = this.request(p, p.slot, program, job, payload)
    if (!request) return false
    const moved = kernel.dispatchJob(p.slot, request, queue)
    if (!moved) kernel.releaseBlocks(request.block, request.bytes)
    if (!moved || kernel.queued > 0) this.missed()
    return moved
  }
  /** Puts what another Worker needs to go on with `p` into the data area, where it belongs to `owner`. */
  private request(
    p: Task,
    owner: number,
    { id: module }: Program,
    job: JobKind,
    payload: Uint8Array,
  ): JobRequest | undefined {
    const { kernel } = this
    const state = packState(p)
    const bytes = state.length + payload.length
    const block = kernel.reserve(owner, bytes)
    if (block === NONE) return undefined
    const data = kernel.data(block, bytes)
    data.set(state)
    data.set(payload, state.length)
    return { ...job, module, block, bytes }
  }
  /** Take the next process that was sent here, or one from the queue. Answers its instance, ready to run. */
  protected takeJob(mayQueue = true): Image | undefined {
    for (
      let slot = this.kernel.nextJob(mayQueue);
      slot !== NONE;
      slot = this.kernel.nextJob(mayQueue)
    ) {
      const image = this.start(slot, this.kernel.takeJob(slot))
      if (image) return image
      // It could not start. The job had made this Worker busy.
      if (!this.hasRunning) this.kernel.setIdle(true)
    }
    return undefined
  }
  /** Whether a program runs here right now. */
  protected abstract get hasRunning(): boolean
  private start(slot: number, job: JobRequest): Image | undefined {
    const { kernel } = this
    if (job.kind === Job.None)
      throw new Error(
        `process ${slot} has no job, so another Worker acts under number ${kernel.worker}`,
      )
    const { counters } = this
    const waited = kernel.queueTime(slot)
    counters.taken++
    counters.takenMs += waited
    counters.takenMostMs = Math.max(counters.takenMostMs, waited)
    const task = this.adoptTask(slot)
    const program = job.module === NONE ? this.programBehind(slot) : this.programs.get(job.module)!
    if (!program) return this.cannotStart(task)
    if (job.kind === Job.Thread) return this.startThread(task, program, job)
    const data = unpackState(kernel.data(job.block, job.bytes), task)
    if (job.kind === Job.Exec) {
      const [argv, environ] = unpack(data)
      kernel.finishJob(slot)
      task.argv = argv
      task.environ = environ
      task.next = program
      // It may have been one of several threads before.
      task.entry = undefined
      return job.module === NONE ? this.startFile(task, program) : this.launch(task)
    }
    const end = job.from + data.length
    const memory = kernel.memoryOf(slot)
    const pages = memory === NONE ? end / PAGE : kernel.memoryPages(memory)
    const image =
      memory === NONE ? this.second(program, task, pages) : this.onMemory(program, memory)
    if (!image) return this.cannotStart(task)
    task.forkResult = job.value
    this.occupy(image, task)
    restore(image, {
      proc: task,
      bytes: data,
      ranges: [{ from: job.from, end }],
      pages,
      arena: job.arena,
      shared: false,
    })
    rewind(image, job.arena, task.entry, this.entrance)
    kernel.finishJob(slot)
    return image
  }

  private cannotStart(p: Task): undefined {
    p.over = exited(CANNOT_START)
    this.finish(p)
  }

  /** The handle of the file that `slot` has open for its next program, or 0. */
  private fileFor(slot: number): number {
    const file = this.kernel.proc(slot, P.Program) - 1
    return file === NONE ? 0 : this.kernel.fileWord(file, F.Object)
  }
  /** The program in that file, which is in `this.stat` then. */
  private programBehind(slot: number): Program | undefined {
    const handle = this.fileFor(slot)
    return handle !== 0 && this.files.fstat(handle, this.stat) === 0 ? this.find() : undefined
  }
  private startFile(p: Task, program: Program): Image | undefined {
    if (!program.module)
      return this.compileFor(p, program, {
        handle: this.fileFor(p.slot),
        bytes: new Uint8Array(this.stat.size),
        at: 0,
      })
    this.kernel.closeProgram(p.slot)
    return this.launch(p)
  }
  /** Start `p` when its program is there and compiled. Answers its instance if that is at once. */
  protected abstract compileFor(p: Task, program: Program, file: ProgramFile): Image | undefined
  /** 0 when all of the file is there, or why it can't be. `BLOCK` while the disk brings more. */
  protected bring({ slot }: Task, file: ProgramFile): number {
    const { files, kernel } = this
    for (let n = 1; n > 0 && file.at < file.bytes.length; file.at += n) {
      files.waiter = slot
      n = files.waited(files.readAt(file.handle, file.bytes.subarray(file.at), file.at))
      if (n < 0) return n
    }
    kernel.closeProgram(slot)
    return 0
  }
  /** Its program is compiled, or could not be, or somebody has ended `p` meanwhile. */
  protected startCompiled(p: Task, program: Program): Image | undefined {
    if (!program.module) this.failureOf(program)
    if (!this.calls.gone(p)) return this.launch(p)
    p.next = undefined
    this.conclude(p, LEAVE)
    this.finish(p)
    return undefined
  }

  /**
   * `posix_spawn`: a child that starts another program, without a fork. When a file that the child opens has to come
   * from the page, the parent waits, and the child is kept with what is done already.
   */
  spawn(p: Task, request: SpawnRequest): number {
    // A handler left the call that made it.
    if (p.preparing && p.preparing.request !== request) this.giveUp(p, p.preparing)
    const begun = p.preparing ? 0 : this.beginSpawn(p, request)
    if (begun !== 0) return begun
    const { child } = p.preparing!
    const result = this.prepare(p, p.preparing!)
    if (result === BLOCK) return BLOCK
    if (result !== GONE) {
      this.giveUp(p, p.preparing!)
      return result
    }
    p.preparing = undefined
    if (child.moved) this.forgetTask(child)
    else this.started(child)
    return child.pid
  }
  private beginSpawn(p: Task, request: SpawnRequest): number {
    const { kernel, calls } = this
    // Load the program while there is no child to undo.
    const path = this.locate(p, request)
    if (typeof path === "number") return path
    const waits = this.loaded(p, path)
    if (waits !== 0) return waits
    const slot = kernel.fork(p.slot)
    if (slot < 0) return slot
    const child = this.child(p, slot)
    kernel.setProc(slot, P.Critical, 0)
    for (let signal = 1; signal <= MAX_SIGNAL; signal++)
      if (request.signalDefault & (1n << BigInt(signal - 1)))
        calls.signal(child, signal, SignalMode.DEFAULT)
    if (request.signalMask !== undefined)
      calls.setSignalMask(child, MaskChange.Set, request.signalMask)
    p.preparing = { request, child, done: 0 }
    return 0
  }
  /** Do what is left for the child. `GONE` when its program can start, `BLOCK` when `p` has to wait first, or why it cannot. */
  private prepare(p: Task, preparing: Preparing): number {
    const { calls } = this
    const { request, child } = preparing
    calls.caller = p
    let result = 0
    while (result >= 0 && preparing.done < request.fileActions.length) {
      result = calls.act(child, request.fileActions[preparing.done]!)
      if (result >= 0) preparing.done++
    }
    const executable = result < 0 ? result : this.locate(child, request)
    if (typeof executable === "string") result = this.exec(child, { ...request, executable })
    else result = executable
    calls.caller = undefined
    return result
  }
  private giveUp(p: Task, { child }: Preparing): void {
    p.preparing = undefined
    child.over = exited(CANNOT_START + 1)
    this.kernel.forgetChild(child.slot)
    this.finish(child)
  }
  /** Start the program of a spawned child while its parent's call is still running. */
  protected abstract started(child: Task): void
  /** The file that a request means. When none can run, the one whose error `exec` is to report. */
  private locate(p: Task, request: SpawnRequest): string | typeof BLOCK {
    const paths = candidates(request)
    let found = paths[0]!
    if (paths.length === 1) return found
    for (const path of paths) {
      const errno = this.lookUp(p, path)
      if (errno === BLOCK) return BLOCK
      if (errno < 0) continue
      found = path
      if (this.files.mayRun(this.stat.row)) break
    }
    return found
  }
  /** `BLOCK` while the program in `path`, or the interpreter that it names, is brought and compiled. Zero also when `exec` will fail. */
  private loaded(p: Task, path: string, scripts = 0): number {
    const { stat } = this
    const errno = this.lookUp(p, path) || this.whole(p)
    if (errno === BLOCK) return BLOCK
    if (errno < 0 || stat.type !== FileType.FILE) return 0
    const known = this.inImage()
    const head = known === NONE ? this.contents(p, path, SCRIPT_LINE) : this.image.bytesOf(known)
    if (typeof head === "number") return head === BLOCK ? BLOCK : 0
    if (!isWasm(head)) {
      const names =
        scripts === MAX_SCRIPTS ? undefined : interpreterOf(head.subarray(0, SCRIPT_LINE))
      return names ? this.loaded(p, names[0]!, scripts + 1) : 0
    }
    const program = this.find()
    if (program.module || program.failure) return 0
    const whole = known === NONE ? this.contents(p, path, stat.size) : head
    if (typeof whole === "number") return whole === BLOCK ? BLOCK : 0
    const same = this.known(program, whole)
    return same.module ? 0 : this.await(p, same, () => whole)
  }

  /** Whether an image stands captured in a fork. */
  protected captured(image: Image): boolean {
    // Only a program that can fork is asked, and none that a user made can.
    return (
      image.program.fork !== undefined &&
      image.place.seat.proc.over === undefined &&
      isCaptured(image)
    )
  }

  /** One line per process and per Worker, for a hang report. */
  describe(): string {
    const local = Array.from(
      this.tasks.values(),
      (p) =>
        `${p.slot}: image=${p.image ? p.image.program.name : "-"} waits=${p.resume !== undefined} seen=${p.seen} over=${p.over}`,
    )
    return [`Worker ${this.kernel.worker}`].concat(this.kernel.describe(), local).join("\n")
  }
}

/** Nothing is under way for it. */
const isSettled = ({ work }: Program): boolean => work === undefined

/** What a process has in its Worker beside its memory: its alarm, how its thread began, its limits, and before them how many bytes that is. */
export function packState({ alarm, alarmEvery, entry, limits }: Task): Uint8Array {
  const rows = Array.from(limits, ([which, [soft, hard]]) => [which, soft, hard]).flat()
  const numbers = new Float64Array(
    [
      0,
      alarm + performance.timeOrigin,
      alarmEvery,
      entry?.number ?? 0,
      entry?.argument ?? 0,
    ].concat(rows),
  )
  numbers[0] = numbers.byteLength
  return new Uint8Array(numbers.buffer)
}
/** Gives it to the process here, and answers the bytes after it. */
export function unpackState(data: Uint8Array, p: Task): Uint8Array {
  const length = new Float64Array(data.slice(0, Float64Array.BYTES_PER_ELEMENT).buffer)[0]!
  const [, alarm, every, number, argument, ...rows] = new Float64Array(
    data.slice(0, length).buffer,
  ) as unknown as [number, number, number, number, number, ...number[]]
  p.alarm = alarm - performance.timeOrigin
  p.alarmEvery = every
  if (number > 0) p.entry = { number, argument }
  for (let at = 0; at < rows.length; at += 3)
    p.limits.set(rows[at]!, [rows[at + 1]!, rows[at + 2]!])
  return data.subarray(length)
}
/** Argument and environment strings for another Worker: two counts, two lengths, then the bytes. */
function pack(argv: StringBlock, environ: StringBlock): Uint8Array {
  const head = new Int32Array([argv.count, argv.bytes.length, environ.count, environ.bytes.length])
  const record = new Uint8Array(head.byteLength + argv.bytes.length + environ.bytes.length)
  record.set(new Uint8Array(head.buffer))
  record.set(argv.bytes, head.byteLength)
  record.set(environ.bytes, head.byteLength + argv.bytes.length)
  return record
}
export function unpack(data: Uint8Array): [StringBlock, StringBlock] {
  const bytes = data.slice()
  const [argc, argBytes, envc, envBytes] = new Int32Array(bytes.buffer, 0, 4) as unknown as [
    number,
    number,
    number,
    number,
  ]
  const from = 4 * Int32Array.BYTES_PER_ELEMENT
  return [
    { count: argc, bytes: bytes.subarray(from, from + argBytes) },
    { count: envc, bytes: bytes.subarray(from + argBytes, from + argBytes + envBytes) },
  ]
}
function isWasm(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === 0 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  )
}

function brief(value: unknown): string {
  if (value instanceof Uint8Array) return `${value.length}b`
  return typeof value === "object" ? "{}" : String(value)
}

const QUIET = new Set(["gone", "deliverable", "spent"])
function traced(
  calls: CombinedCalls,
  worker: number,
  trace: (line: string) => void,
): CombinedCalls {
  return new Proxy(calls, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown
      if (typeof value !== "function" || QUIET.has(String(name))) return value
      return (p: Task, ...rest: unknown[]) => {
        const result = (value as (...args: unknown[]) => unknown).call(target, p, ...rest)
        const shown = rest.map(brief)
        trace(`${worker}/${p?.slot} ${String(name)}(${shown.join(", ")}) = ${brief(result)}\n`)
        return result
      }
    },
  })
}
export { FT_FILE }
