/**
 * What every Worker does with programs: compile and start them, lend an instance to a forked child, and
 * give it back. How a program waits is the business of `suspend-host.ts` and `lane/lane-host.ts`.
 */
import { BLOCK, type ExecRequest, GONE, type SpawnRequest } from "../abi/calls.ts"
import { candidates, HEAD_BYTES } from "../abi/exec-request.ts"
import { causeOf, clearSeat, type Entrance, type Placement } from "../abi/placement.ts"
import { LEAVE } from "../abi/trap.ts"
import { EACCES, EAGAIN, ENOEXEC, ENOMEM, SignalMode } from "../abi/wire.ts"
import { type StartedAs, unpackStart } from "./start-request.ts"
import {
  alarmOf,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  type StoreStat as Stat,
  CombinedCalls,
  type Lifecycle,
  type Around,
  type CoreModules,
  RustCore,
  type Files,
  Condemned,
  Errno,
  type JobRequest,
  type Kernel,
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
  Waiter,
  wasSignaled,
  hasBegun,
  isBeginning,
  notStarted,
  type Preparing,
  Task,
  type ThreadEntry,
} from "../core.ts"
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import { type KnownMemory, MOST_PAGES, SharedImages } from "./shared-images.ts"
import { compileNow } from "./compile.ts"
import { type Callers, callersNow, copiesIn, ForkMap } from "./fork-stack.ts"
import { forkErrno } from "./fork-errno.ts"
import { stepped } from "./stepped.ts"
import {
  adopt,
  arenaOf,
  type Compiled,
  type CompiledFile,
  copyMemory,
  dropLarge,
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
  type Program,
  restore,
  rewind,
  rootsOf,
  save,
  type SharedMemory,
  type Snapshot,
  spareMemory,
  whole,
  wholeFrom,
} from "./program.ts"
import { pack, packState, unpack, unpackState } from "./hand-over.ts"
import { compileAhead, isWasm, keyOf, type Lent, ProgramFile, worked } from "./program-file.ts"
import { KnownPrograms } from "./known-programs.ts"
import { Starting } from "./starting.ts"
import { MemoryBudget, NoRoom, ROOM_TRIES, ROOM_WAIT_MS } from "./memory-budget.ts"
import { type Copies, type Counters, type HostOptions, Spread } from "./options.ts"
import { forkInside, OtherVersion } from "./packed.ts"
import { Slots } from "./slots.ts"
import { traced } from "./traced.ts"
import type { SystemImage } from "../late/system-image.ts"
import { FOREIGN } from "../late/vouched.ts"

const FAULT_STATUS = 1
const CANNOT_START = 126
/** The tables count a program's time in units of 0.01 ms. */
const TIME_UNITS = 100
type JobKind = Pick<JobRequest, "kind" | "value" | "arena" | "from">
const START: JobKind = { kind: Job.Exec, value: 0, arena: 0, from: 0 }

const MANY_LOOKS = 100
/** Other Workers start the threads of a program from outside from its file, so the process holds that open. Only a job gives it one. */
const keepsFile = ({ id, shared }: Program): boolean => id === NONE && shared
/** What another Worker must have to go on with a process of `program` that this one has captured. */
export const resumeJob = ({ isWhole }: Program): Job => (isWhole ? Job.ResumeWhole : Job.Resume)
const usualCore = (modules: CoreModules, around: Around): RustCore => new RustCore(modules, around)
export const mapOf = (program: Program): ForkMap =>
  (program.forkMap ??= new ForkMap(program.module!))

/** What a file turned out to be, and that compiled unless it was already. */
interface Made {
  readonly is: Program
  readonly compiled: Compiled | undefined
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
  protected readonly budget: MemoryBudget
  readonly core: RustCore | undefined
  readonly meteredCalls: number
  protected readonly tasks = new Map<number, Task>()
  readonly programs: KnownPrograms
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
    this.programs = new KnownPrograms(image)
    this.spread = options.spread ?? Spread.BUSY
    this.budget = new MemoryBudget(
      kernel,
      () => this.shared.held,
      () => this.giveUpKept(),
      options.memory,
      options.checked,
    )
    const { core, coreOf = usualCore } = options
    this.core = core && coreOf(core, kernel)
    kernel.core = this.core
    this.slots = new Slots(
      options.kept,
      options.checked ? (program) => this.untouched(program) : undefined,
      (pages) => this.budget.count(-pages),
      () => this.shared.makeRoom(),
    )
    this.shared = new SharedImages(kernel, options.mostPages ?? MOST_PAGES, this.budget, (known) =>
      options.shareMemory?.(known),
    )
    kernel.onStarving = () => this.slots.makeRoom()
    files.questions.tell = options.want
    engine.doing = (what) => kernel.doing(what)
    // The buffer of a host before this one, as tests have it, counts for the kernel of that one.
    dropLarge()
    spareMemory.counts = (pages) => this.budget.count(pages)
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
    const { id, key } = compiled
    const program = key === undefined ? this.programs.of(id) : this.programs.in(key)
    if (!program.module) {
      this.ready(program, compiled)
      this.askJobs()
    } else this.learnCopies(program, compiled)
  }
  /** Another Worker compiled the program in a file. */
  learnFile({ key, compiled }: CompiledFile): void {
    const program = this.programs.in(key)
    if (compiled.id === NONE) {
      if (!program.module) this.ready(program, compiled)
      return
    }
    this.learn(compiled)
    program.same = this.programs.of(compiled.id)
  }
  /** Another Worker, or the page, made a shared memory. */
  learnMemory(known: KnownMemory): void {
    this.shared.learn(known)
    this.askJobs()
  }
  private ready(program: Program, compiled: Compiled): void {
    adopt(program, compiled)
    if (program.id !== NONE) this.kernel.addModule(program.id, Job.Exec)
    this.learnCopies(program, compiled)
    this.wakeWaiting(program)
  }
  private wakeWaiting(program: Program): void {
    for (const slot of program.waiting.splice(0)) this.kernel.wakeProcess(slot)
  }
  /** The program in the file that `stat` describes, when that is certain without a look into it. */
  private knownIn(stat: Stat): Program | undefined {
    const program = this.inImage(stat)
    return program === NONE ? this.programs.settledIn(keyOf(stat)) : this.programs.of(program)
  }
  /** The program of the system image that is this file, or `NONE`. */
  private inImage({ type, aux, source }: Stat): number {
    return type === FileType.FILE && aux !== 0 ? this.image.find(source) : NONE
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
  /** The program of the image that this file is, also when its contents were brought into the volume. */
  private async programOfFile(path: string, { type, aux, source, size }: Stat): Promise<number> {
    if (type !== FileType.FILE) return NONE
    return aux !== 0
      ? this.image.find(source)
      : this.image.copiedIn(await this.files.get(path, size))
  }
  /** The same by its name in the image. */
  async programFor(name: string): Promise<Program> {
    await this.preload(name)
    return this.programs.of(this.image.entries.findIndex((entry) => entry.name === name))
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
  /** Compile without waiting for it. The bytes stay as they are. Whoever waits looks for the program again, and may find the original then. */
  protected load(program: Program, bytes: Uint8Array): void {
    // Async, so that a copy for which there is no memory fails like the rest, after whoever asks has begun to wait.
    this.loadWith(program, async (signal) => this.identify(program, bytes.slice(), signal))
  }
  /** The same for a program from a file, for which nothing is under way. */
  private loadFile(program: Program, lent: Lent, fail?: (error: unknown) => void): void {
    const make = (signal: AbortSignal): Promise<Made> =>
      this.identify(program, lent.bytes, signal).finally(() => lent.back())
    this.loadWith(program, make, fail)
  }
  private loadWith(
    program: Program,
    make: (signal: AbortSignal) => Promise<Made>,
    fail = (error: unknown): void => this.refuse(program, error),
  ): void {
    void this.workOn(
      program,
      make,
      ({ is, compiled }) => {
        if (is !== program) program.same = is
        if (compiled) this.compiled(is, compiled)
      },
      fail,
    ).then(() => this.prepareFork(program.same ?? program))
  }
  /** Finds out what a file is, and compiles it. Nobody else changes `source`, so what is compiled is what was compared. */
  private async identify(
    program: Program,
    source: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<Made> {
    const is = await this.numbered(program, source)
    if (is.module) return { is, compiled: undefined }
    const compiled = await this.options.compile(is.id, source, this.options.checked, signal)
    // The image has the bytes of its own programs, and other files may have changed when the first fork comes.
    const isKept = compiled.fork !== undefined && is.id >= this.image.entries.length
    return { is, compiled: isKept ? { ...compiled, source: shared(source) } : compiled }
  }
  /**
   * What a file is, when it is a copy of a program of the image or the page vouches for it. Such a program needs no check, and
   * can do all that it can under its own name.
   */
  private async numbered(program: Program, source: Uint8Array): Promise<Program> {
    if (program.id !== NONE) return program
    const { image } = this
    // Before the look, so that one that comes meanwhile counts as new.
    program.vouched = image.vouched.count
    const index = await image.copiedIn(source)
    const number = index === NONE ? await image.vouched.numberOf(source) : index
    return number === NONE ? program : this.programs.of(number)
  }
  /** Not when the program is wrong but when there was no memory or no Worker for it, it may work the next time. */
  private refuse(program: Program, error: unknown): void {
    this.options.diagnostic?.(`cannot compile ${program.name}: ${String(error)}\n`)
    if (error instanceof OtherVersion) this.options.complain?.(error.message)
    program.failure = reasonOf(error)
  }
  /** Tells why a program cannot run. */
  private failureOf(program: Program): number {
    const { failure } = program
    if (failure !== ENOEXEC) program.failure = 0
    return failure
  }
  protected compiled(program: Program, compiled: Compiled): void {
    if (program.module) return
    this.ready(program, compiled)
    if (program.id !== NONE) this.options.share?.(compiled)
    // Its threads are about to start in other Workers. Without this each of those would prepare it again.
    else if (program.shared) this.options.share?.({ ...compiled, key: program.name })
  }
  /** Compile while this Worker waits for it. */
  protected loadNow(program: Program, bytes: Uint8Array): void {
    try {
      this.compiled(
        program,
        compileNow(
          program.id,
          bytes.slice(),
          this.options.admit,
          this.options.checked,
          this.core !== undefined,
        ),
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
    const program = this.programs.of(id)
    if (program.module) return Promise.resolve()
    this.load(program, this.image.bytesOf(id))
    return worked(program)
  }
  /** The other Workers hear of the program in this file, if it could be compiled. */
  async compileAhead(path: string): Promise<void> {
    const { files, budget, programs } = this
    const load = (program: Program, lent: Lent): void =>
      this.loadFile(program, lent, (error) => {
        this.refuse(program, error)
        // A start would end by this one, and the next time it may work. So whoever waits here finds no failure, and tries again.
        this.failureOf(program)
      })
    const file = await compileAhead({ files, budget, programs, load }, path)
    if (file) this.options.shareFile?.(file)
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
  private make(program: Program, memory?: WebAssembly.Memory): Image {
    return instantiate(
      program,
      makePlace(program, this.calls, this.placement, this.core, memory),
      this.entrance,
      (image, missing) => this.budget.grow(image, missing),
    )
  }
  /** Bind an image to a process and make its signal handlers callable. */
  protected occupy(image: Image, p: Task): void {
    const { seat, guest, beside } = image.place
    seat.proc = p
    beside?.enter(p.slot)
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
    const { first } = program
    const memory = this.slots.takeMemory(program)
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
  /** What every later run of the program must find. This instance has not run yet. */
  protected firstBytes({ program: { first }, place: { guest } }: Image): Uint8Array {
    return guest.bytes.slice(first.from, first.from + first.length)
  }
  /** Give up what nobody uses here. */
  private giveUpKept(): void {
    this.counters.starved++
    this.slots.makeRoom()
  }
  /**
   * The same, and stop this Worker for a moment until the others have done so too. Answers whether there may be room now. An
   * engine can still collect garbage, but the budget has nothing more unless somebody has given something up.
   */
  private makeRoom(isOverBudget: boolean): boolean {
    const { kernel } = this
    const held = kernel.memoryHeld()
    this.giveUpKept()
    kernel.starve()
    kernel.nap(ROOM_WAIT_MS)
    return !isOverBudget || kernel.memoryHeld() < held
  }
  /** The errno for the last program that got none, or `BLOCK` when it has to wait for room. */
  protected whyNoInstance = ENOMEM
  /**
   * An instance for `program` in process `p` with room for `pages`, or undefined when there is none. This Worker stops while
   * others make room for it, unless `mayWait` says that `p` can wait for that by itself.
   */
  protected instance(program: Program, p: Task, pages = 0, mayWait = false): Image | undefined {
    this.whyNoInstance = ENOMEM
    program.runs++
    for (let tries = 0; ; tries++) {
      try {
        if (program.shared) return this.sharedInstance(program, p, pages)
        return this.ownInstance(program, pages)
      } catch (error) {
        const isOverBudget = error instanceof NoRoom
        const mayHelp = isOverBudget ? !error.isForGood : isFailedAllocation(error)
        if (mayWait && isOverBudget && mayHelp) {
          // This run is still to come.
          program.runs--
          this.whyNoInstance = BLOCK
          return undefined
        }
        if (mayHelp && tries < ROOM_TRIES && this.makeRoom(isOverBudget)) continue
        this.options.diagnostic?.(`no instance of ${program.name}: ${String(error)}\n`)
        this.whyNoInstance = reasonOf(error)
        return undefined
      }
    }
  }
  private ownInstance(program: Program, pages: number): Image {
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
  /** The first instance of a process on a shared memory. With `pages` the caller puts a program into it. */
  private sharedInstance(program: Program, p: Task, pages: number): Image {
    const memory = this.shared.memoryFor(program, p.home)
    const size = Math.max(pages, program.first.pages)
    // The program may say how large its memory is at least, and the engine compares.
    const had = Math.min(this.shared.grow(memory.memory, size), size)
    const image = this.threadImage(program, memory)
    const before = memory.size.value
    image.exports.__waffle_clear(0, before * PAGE)
    // The program before may have written behind its own end. The rest of that is cleared when this one grows to there.
    image.exports.__waffle_clear(before * PAGE, had * PAGE)
    memory.size.value = size
    if (program.first.length > 0) {
      // The bytes that came with the instance are gone now as well. Another one brings them again.
      this.shared.drop(image)
      return this.threadImage(program, memory)
    }
    if (pages === 0) fillMemory(image)
    return image
  }
  private threadImage(program: Program, memory: SharedMemory): Image {
    const kept = this.shared.take(program, memory.number)
    if (kept) return kept
    return this.shared.make(program, memory, () =>
      instantiate(
        program,
        makePlace(program, this.calls, this.placement, this.core, memory.memory),
        this.entrance,
        memory,
      ),
    )
  }
  /** An instance for the program that `p` has become. Undefined when there is none, or not yet. */
  protected launch(p: Task): Image | undefined {
    const program = p.next!
    if (!keepsFile(program)) this.closeFile(p.slot)
    const image = this.instance(program, p, 0, true)
    if (!image && this.whyNoInstance === BLOCK) return this.launchWithRoom(p, program)
    p.next = undefined
    if (!image) return this.notLaunched(p, this.whyNoInstance)
    image.start = image.main
    this.occupy(image, p)
    hasBegun(this.kernel, p.slot)
    if (program.asksInherited) p.inherited = this.openIn(p.home)
    return image
  }
  /** Starts `p` once there is room for its program, or ends it when there will be none. */
  protected abstract launchWithRoom(p: Task, program: Program): undefined
  /** The program before it is gone, so only a command of the page can still say why. */
  private notLaunched(p: Task, errno: number): undefined {
    p.over = isBeginning(this.kernel, p.slot) ? notStarted(errno) : signaled(Signal.KILL)
    this.finish(p)
  }
  private openIn(slot: number): number[] {
    const words = Array.from({ length: this.kernel.fdHigh(slot) }, (_, fd) =>
      this.kernel.fdWord(slot, fd),
    )
    return words.flatMap((word, fd) => (word && !(word & FD_PREOPEN) ? [fd] : []))
  }

  // Threads

  spawnThread(p: Task, argument: number): number {
    const { image, home } = p
    if (!image || image.number === NONE || !this.alone(image)) return -EAGAIN
    const { id, name } = image.program
    // One without a number is only in the file that the process holds, and not even there once somebody has written to it. On Linux nobody could have.
    const file = id === NONE ? this.fileFor(home) : undefined
    if (id === NONE && file?.key !== name) return -EAGAIN
    p.threaded = true
    const module = id === NONE ? FOREIGN : id
    const thread = this.kernel.spawnThread(p.slot, module, argument, file?.version)
    if (this.kernel.queued > 0) this.missed()
    return thread
  }
  /** Says that a thread runs no code of its program, so that another one may copy their memory, and its parent hear of a stop. */
  protected standStill(p: Task): void {
    this.kernel.setRunning(p.slot, false)
    this.tellStill(p)
  }
  /** Whoever waits until the threads of `p` stand still looks again. */
  protected tellStill(p: Task): void {
    const { kernel } = this
    const seen = kernel.parkedAt
    if (kernel.mustHold(p.home)) kernel.tellHolder(p.slot)
    kernel.stoodStill(p.home)
    kernel.parkedAt = seen
  }
  /**
   * Says that the thread runs, and then looks whether it may. Who holds the threads or stops them does it the other way
   * around, so one of the two always sees the other.
   */
  protected mayRun(p: Task): boolean {
    const { kernel } = this
    kernel.setRunning(p.slot, true)
    kernel.blockUntil(p.slot)
    const mayRun = !kernel.mustHold(p.home) && !kernel.isStopped(p.slot)
    if (mayRun || this.calls.gone(p)) return true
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
    program: Program | undefined,
    { from, arena, value }: JobRequest,
  ): Image | undefined {
    this.counters.threads++
    p.threaded = true
    p.entry = { number: arena, argument: value }
    try {
      if (!this.calls.gone(p)) {
        if (!program?.module) throw new Error("its program is not there any more")
        return this.beginThread(p, this.threadImage(program, this.shared.get(from)), p.entry)
      }
      p.over = this.kernel.exitOf(p.slot)
    } catch (error) {
      this.options.diagnostic?.(`no thread of process ${p.home}: ${String(error)}\n`)
      p.over = signaled(Signal.KILL)
    }
    this.finish(p)
    return undefined
  }
  private beginThread(p: Task, image: Image, { number, argument }: ThreadEntry): Image {
    const { exports } = image
    const run = exports.__waffle_thread ?? exports.wasi_thread_start!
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
    if (error !== undefined && error !== LEAVE) image.spoiled = true
    this.conclude(p, causeOf(image.place.seat, error))
  }
  /** The program of `p` is no longer in any call. `error` as in `outcome`. */
  protected conclude(p: Task, error: unknown): void {
    if (error !== undefined && error !== LEAVE) this.abandonCall()
    if (p.over !== undefined || p.next || p.moved) return
    const told = this.toldStatus(p)
    if (told !== undefined) p.over = told
    else if (error === undefined) p.over = p.slot === p.home ? exited(0) : THREAD_OVER
    else p.over = this.fault(p, error)
  }
  /**
   * Whatever cut a program off, such as a full stack, may have done so in the middle of a call. Then others wait for its lock,
   * and what it has noted here would count for the next call of somebody else.
   */
  private abandonCall(): void {
    this.files.waiter = Waiter.NOBODY
    this.calls.halfOpen = 0
    this.core?.abandon()
    this.kernel.abandon()
    this.files.closeKept()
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
    this.endStarts(p)
    if (p.awaited) this.waitNoMore(p)
    this.tasks.delete(p.slot)
    this.kernel.setLoad(this.tasks.size)
    if (p.taken !== 0) this.kernel.giveBack(p.slot, p.taken)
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
    this.endStarts(p)
    this.tasks.delete(p.slot)
    this.kernel.setLoad(this.tasks.size)
  }
  protected nextLender(lenders: Snapshot[]): Snapshot | undefined {
    for (;;) {
      const lender = lenders.pop()
      if (!lender || !this.calls.gone(lender.proc)) return lender
      this.bury(lender, lenders)
    }
  }
  /** Take away the processes that do not have to wait until the one in `image` has left it. `vfork` parents do. */
  protected free({ lenders }: Image): Snapshot[] {
    return lenders.splice(0, lenders.findLastIndex(({ shared }) => !shared) + 1)
  }
  /** It was killed while its child had its instance. What it had goes to the nearest of `lenders`, which wait behind it. */
  protected bury(lender: Snapshot, lenders: Snapshot[]): void {
    const next = lenders.at(-1)
    if (next) this.kernel.passMemory(lender.proc.home, next.proc.home)
    // Of a `vfork` parent only the stack is saved. The rest of its memory is what was saved of this child.
    if (next?.shared && !lender.shared) lenders[lenders.length - 1] = this.inherited(lender, next)
    else this.release(lender)
    lender.proc.over ??= this.toldStatus(lender.proc) ?? signaled(Signal.KILL)
    this.finish(lender.proc)
  }
  private inherited(child: Snapshot, parent: Snapshot): Snapshot {
    const before = heldBy(child) + heldBy(parent)
    const all = wholeFrom(child, parent)
    this.budget.count(heldBy(all) - before)
    return all
  }
  /** What was saved is not needed any more. */
  protected release(snapshot: Snapshot): void {
    this.budget.count(-heldBy(snapshot))
    forget(snapshot)
  }
  // Fork

  forkReserve(p: Task): number {
    const result = this.mayFork(p)
    if (result !== BLOCK) p.callers = undefined
    return result
  }
  private mayFork(p: Task): number {
    if (this.kernel.isFull) return -EAGAIN
    const image = p.image!
    const { program } = image
    // Its stack is not under this call any more when the call is made again after a wait.
    if (!program.isWhole) p.callers ??= this.lookAtStack(image)
    const failure = this.takeForkFailure(program, p)
    const isCovered = this.coversCallers(program, p)
    if (!isCovered) return failure === 0 ? this.awaitCompanion(p, program) : -failure
    const errno = this.lendsMemory(p) ? 0 : this.budget.roomFor(p, p, pagesOf(image))
    if (errno !== 0) return errno
    return this.getsCopies(image) ? 0 : -ENOMEM
  }
  /** Its next child borrows its memory. One of a signal handler, or beside other threads, always gets its own, see `copyApart`. */
  private lendsMemory({ borrowed, handlers, slot }: Task): boolean {
    return borrowed && handlers === 0 && !this.kernel.hasThreads(slot)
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
    if (!this.getsCopies(image)) return true
    return (
      !program.isWhole &&
      !mapOf(program).coversSaved(place.guest.bytes, arenaOf(image), program.copies)
    )
  }
  /** Gives `image` the copies that are here. False when the engine has no room for them. */
  protected getsCopies(image: Image): boolean {
    try {
      makeForkable(image)
      return true
    } catch (error) {
      this.options.diagnostic?.(`no copies for ${image.program.name}: ${String(error)}\n`)
      return false
    }
  }
  /** Why the copies that `p` has waited for did not come, or 0. Its next fork tries again. */
  protected takeForkFailure({ forkFailures }: Program, p: Task): number {
    const failure = forkFailures.get(p) ?? 0
    forkFailures.delete(p)
    return failure
  }
  willFork({ image }: Task): void {
    const { program } = image!
    if (program.fork && program.companions.length === 0) this.loadCompanion(program)
  }
  /** `BLOCK` while the program's companion is made, for a host whose programs can suspend. */
  protected abstract awaitCompanion(p: Task, program: Program): number
  protected loadCompanion(program: Program): void {
    const file = program.companions.length
    void this.workOn(
      program,
      (signal) =>
        this.options.companion(
          { id: program.id, module: program.module!, bytes: () => this.bytesOf(program) },
          file,
          signal,
        ),
      (copies) => this.gotCopies(program, copies, file),
      (error) => this.noCompanion(program, error),
    )
  }
  /** Only a program with a number can fork. */
  private bytesOf({ id, source }: Program): Uint8Array<ArrayBuffer> {
    return (source ?? this.image.bytesOf(id)).slice()
  }
  private gotCopies(program: Program, { module: copies, hasAll }: Copies, file: number): void {
    // Another Worker may have been faster.
    if (program.companions.length > file) return
    const all = program.companions.concat(copies)
    this.canFork(program, all, hasAll ? all.length : program.fork!.files)
    const { id, module, first, again, shared, long, tables, fork, outside, companions, source } =
      program
    if (id === NONE) return
    this.options.share?.({
      id,
      module: module!,
      first,
      again,
      shared,
      long,
      tables,
      fork,
      outside,
      companions,
      source,
    })
  }
  protected noCompanion(program: Program, error: unknown): void {
    this.options.diagnostic?.(`${program.name} cannot fork: ${String(error)}\n`)
    if (program.isWhole) return
    const errno = forkErrno(error)
    for (const slot of program.waiting) {
      const p = this.tasks.get(slot)
      if (p) program.forkFailures.set(p, errno)
    }
  }
  /** Takes the copies that another Worker has. Instances here may have some already, and these keep their places. */
  private learnCopies(program: Program, { companions = [], fork }: Compiled): void {
    const { companions: own, isWhole } = program
    if (isWhole || !fork || companions.length === 0) return
    if (companions.length > own.length) return this.canFork(program, companions, fork.files)
    // The other one has made all of them, instead of the part that is here.
    if (companions.length === fork.files)
      this.canFork(program, own.concat(companions), own.length + companions.length)
  }
  /** `files`: with so many modules it has all copies. */
  private canFork(
    program: Program,
    companions: readonly WebAssembly.Module[],
    files: number,
  ): void {
    program.companions = companions
    program.fork = { ...program.fork!, files }
    if (program.isWhole) program.source = undefined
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
    this.budget.count(heldBy(saved))
    const slot = this.kernel.fork(parent.slot)
    parent.borrowed = false
    if (slot < 0) {
      parent.forkResult = slot
      this.release(saved)
      return rewind(image, saved.arena, parent.entry, this.entrance)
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
   * own at once, and `goOn` lets it go on there. Answers its instance, or undefined when there is no room. The program has
   * waited for that before, see `mayFork`.
   */
  protected copyApart(
    image: Image,
    parent: Task,
    goOn: (copy: Image, child: Task) => void,
  ): Image | undefined {
    this.counters.forks++
    const slot = this.kernel.fork(parent.slot)
    parent.forkResult = slot < 0 ? slot : -ENOMEM
    if (slot < 0) return undefined
    const child = this.child(parent, slot)
    const pages = pagesOf(image)
    const copy = this.second(image.program, child, pages, true)
    if (!copy) {
      child.over = signaled(Signal.KILL)
      this.kernel.forgetChild(slot)
      this.finish(child)
      return undefined
    }
    copyMemory(image, copy, pages)
    this.occupy(copy, child)
    goOn(copy, child)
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
    task.alarm = alarmOf(kernel, slot)
    this.startClock(task)
    this.tasks.set(slot, task)
    this.files.greet(slot)
    this.kernel.setLoad(this.tasks.size)
    return task
  }
  /** An instance for a program that forked, which had `pages`. Undefined when there is no room for all of it, see `instance`. */
  protected second(program: Program, p: Task, pages: number, mayWait = false): Image | undefined {
    const image = this.instance(program, p, pages, mayWait)
    return image && this.withCopies(image)
  }
  private withCopies(image: Image): Image | undefined {
    if (this.getsCopies(image)) return image
    image.spoiled = true
    this.putAway(image)
    return undefined
  }
  /** An instance on a memory that already has what the process needs. */
  private onMemory(program: Program, memory: number): Image | undefined {
    try {
      return this.withCopies(this.threadImage(program, this.shared.get(memory)))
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
    this.budget.count(heldBy(all) - heldBy(lender))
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

  /** Starts the first of `names` that can. Only a search along `PATH` has several. */
  exec(p: Task, asked: ExecRequest, names: readonly string[] = [asked.executable]): number {
    const start = this.startOf(p, asked, names)
    const result = this.found(p, start) || this.startFound(p, start, start.program!)
    if (result === GONE) this.endStarts(p)
    else if (result !== BLOCK) this.endStart(p)
    return result
  }
  /** The start that this call has begun, or a new one. A signal handler may have left the call before. */
  private startOf(p: Task, asked: ExecRequest, names: readonly string[]): Starting {
    if (p.starting?.asked === asked) return p.starting
    this.endStart(p)
    return (p.starting = new Starting(asked, names))
  }
  private endStart(p: Task): void {
    p.starting?.close()
    p.starting = undefined
  }
  /** Also those of the calls whose handler has started another program, or has ended this one. */
  private endStarts(p: Task): void {
    this.endStart(p)
    for (const start of p.startsAside.splice(0)) start?.close()
  }
  /** 0 when it is certain which program is at the first name that can start. `BLOCK` until then, or why there is none. */
  private found(p: Task, start: Starting): number {
    // What follows needs no directory any more, and may keep the program's file in the same place.
    return this.calls.letGo(p, this.find(p, start))
  }
  private find(p: Task, start: Starting): number {
    while (!start.program) {
      const errno = start.file ? this.examine(p, start, start.file) : this.follow(p, start)
      if (errno === BLOCK) return BLOCK
      const why = errno === 0 ? 0 : start.goOn(errno)
      if (why !== 0) return why
    }
    return 0
  }
  private startFound(p: Task, start: Starting, program: Program): number {
    if (this.leavesEarly(p, program)) return this.become(p, start, program)
    const waits = this.prepared(p, start, program)
    if (waits !== 0) return waits
    const next = start.program!
    if (!next.module) return -this.failureOf(next)
    return this.startsApart(p, next) ? this.startApart(p, start, next) : this.become(p, start, next)
  }
  /** 0 when `program` is compiled or can't be. `BLOCK` until then, or why its file can't be read. */
  private prepared(p: Task, { file }: Starting, program: Program): number {
    if (program.module || program.failure) return 0
    const asker = this.calls.caller ?? p
    // Only a program without a number is compiled from its file.
    if (program.id === NONE && !program.work) return this.compileFile(asker, program, file!)
    // Its bytes are in the image, or with the compiler already.
    file?.forget()
    if (program.work) return this.waitFor(asker, program)
    return this.await(asker, program, () => this.image.bytesOf(program.id))
  }
  /** `BLOCK` while `program` is read and compiled, or why it can't be read. */
  protected compileFile(p: Task, program: Program, file: ProgramFile): number {
    const bytes = file.readAll(p)
    if (typeof bytes === "number") return bytes
    this.loadFile(program, file.lend())
    return this.waitFor(p, program)
  }
  /** Follow the name to a file, and open that unless it is certain already what is in it. */
  private follow(p: Task, start: Starting): number {
    const { calls, files, stat } = this
    const path = start.request.executable
    const errno = this.lookUp(p, path)
    if (errno < 0) return errno
    if (!files.mayRun(stat)) return -EACCES
    const program = this.knownIn(stat)
    if (program && !this.needsFile(p, program)) return start.finds(program)
    calls.mayWait(p)
    // Whoever may execute it needs no right to read it.
    const handle = files.waited(files.open(this.dirOf(p, path), path, OpenFlag.PATH, 0))
    if (handle < 0) return handle
    // The name may lead to another file by now. From here on only the one that is open counts.
    files.fstat(handle, stat)
    start.opens(new ProgramFile(files, handle, stat, this.budget))
    return files.mayRun(stat) ? 0 : -EACCES
  }
  /** Find out what is in the file that is open. A script names another one, which is next. */
  private examine(p: Task, start: Starting, file: ProgramFile): number {
    if (file.isPending) return this.arrived(p, start, file)
    const asker = this.calls.caller ?? p
    const head = file.read(HEAD_BYTES, asker)
    if (typeof head === "number") return head
    if (!isWasm(head)) return start.interpret(head)
    return start.finds(this.programs.in(file.key))
  }
  /** Looks at the open file again, until its contents are there or it is one of the image. */
  private arrived(p: Task, start: Starting, { handle, row }: ProgramFile): number {
    const { files, stat } = this
    files.fstat(handle, stat)
    const known = this.inImage(stat)
    if (known !== NONE) return start.finds(this.programs.of(known))
    if (stat.aux !== 0) return this.whole(p, row)
    start.opens(new ProgramFile(files, handle, stat, this.budget))
    return 0
  }
  /** Whether another Worker will read this program. It has no number by which that one could know it. */
  private needsFile(p: Task, program: Program): boolean {
    return program.id === NONE && this.startsApart(p, program)
  }
  private startsApart(p: Task, program: Program): boolean {
    return this.kernel.hasThreads(p.slot) || this.mustLeave(p, program) || keepsFile(program)
  }
  private become(p: Task, { request, name }: Starting, program: Program): number {
    this.counters.execs++
    this.files.questions.forget(p.slot)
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
    // Another thread may have left it the alarm since it last looked, and with one thread nobody looks again.
    p.alarm = alarmOf(this.kernel, p.slot)
    if (p.image) this.returnMemory(p.image, p)
    if (program.id === NONE || !this.goesAway(p) || !this.send(p, program)) p.next = program
    return GONE
  }
  /**
   * Whether `p` leaves the instance that its parent has lent it before its next program is compiled. The parent goes on in
   * there at once then. It would need a second instance otherwise, and a memory for it. Only for programs of the image, which
   * can be compiled. For any other file `exec` may still have to answer that it can't.
   */
  private leavesEarly(p: Task, program: Program): boolean {
    const isInImage = program.id !== NONE && program.id < this.image.entries.length
    if (program.module || program.failure || !isInImage || this.hasLane(program)) return false
    if (this.kernel.hasThreads(p.slot) || !p.image || p.image.lenders.length === 0) return false
    return this.compilesLater(this.image.bytesOf(program.id))
  }
  /** Whether a process can be there without an instance while its program is compiled, and whether that takes long. */
  protected compilesLater(_bytes: Uint8Array): boolean {
    return false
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
  /** `BLOCK` while the contents of an open file are still to come. 0 when they are there. */
  private whole(p: Task, row: number): number {
    const { calls, files } = this
    if (!files.isElsewhere(row)) return 0
    calls.mayWait(p)
    return files.waited(calls.bringContents(row))
  }
  /** Whether `program` cannot start in this Worker. */
  protected mustLeave(_p: Task, program: Program): boolean {
    return this.hasLane(program) || !program.module
  }
  /** Let another Worker start `program`, because this one can't, or because the other threads of `p` have to leave theirs first. */
  private startApart(p: Task, { request, name, file }: Starting, program: Program): number {
    const { calls, kernel } = this
    const { executable, argv, environ } = request
    // Whatever can fail comes before the old program is gone. Another Worker reads a program from the file that this one has open.
    const errno = program.id === NONE ? calls.keepProgram(p.slot, file!.handle) : 0
    if (errno < 0) return errno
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
      kernel.replace(p.slot, job, this.onlyIn(p, program), runs)
      return GONE
    }
    runs()
    kernel.prepareExec(p.slot)
    if (p.image) this.returnMemory(p.image, p)
    this.giveAway(p, program, job)
    return GONE
  }
  /** The one Worker that can start `program`, or `NONE` for any that has its module. */
  private onlyIn(p: Task, program: Program): number {
    if (this.hasLane(program)) return this.kernel.bell!.worker
    // It is compiled here already.
    return keepsFile(program) && !this.mustLeave(p, program) ? this.kernel.worker : NONE
  }
  private giveAway(p: Task, program: Program, job: JobRequest): void {
    const { kernel } = this
    const only = this.onlyIn(p, program)
    this.stopClock(p)
    this.standStill(p)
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
      (this.options.lanes ?? []).includes(this.image.nameOf(id))
    )
  }
  private dirOf(p: Task, path: string): number {
    this.calls.actFor(p.home)
    if (path.charCodeAt(0) === 47) return ROOT_INO
    return this.calls.cwd(p)
  }
  /** Whether a program that is about to start should do so in another Worker. */
  protected goesAway(p: Task): boolean {
    // The first program of a command was sent here just now.
    if (this.spread === Spread.NONE || isBeginning(this.kernel, p.slot)) return false
    return (
      this.isCrowded(p) ||
      (this.spread !== Spread.CROWDED && this.kernel.isBackground(p.slot)) ||
      (this.spread === Spread.STAGES && this.isStage(p))
    )
  }
  /** Whether a process that is about to start or was just forked should wait for another Worker instead of sharing this one. */
  private mayQueue(p: Task, program: Program, kind: Job): boolean {
    if (this.spread === Spread.NONE || !this.isCrowded(p)) return false
    // Only a Worker that has compiled a program takes it from the queue, and perhaps none ever does.
    if (!program.module) return false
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
    this.standStill(p)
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
  /**
   * Take the next process that was sent here, or one from the queue. Answers its instance, ready to run. The first program
   * of a command has none yet when it begins. It runs all the same, so nobody else is taken from the queue then.
   */
  protected takeJob(mayQueue = true): Image | undefined {
    for (
      let slot = this.kernel.nextJob(mayQueue);
      slot !== NONE;
      slot = this.kernel.nextJob(mayQueue && !this.hasRunning)
    ) {
      const image = this.startJob(slot)
      if (image) return image
      // It could not start. The job had made this Worker busy.
      if (!this.hasRunning) this.kernel.setIdle(true)
    }
    return undefined
  }
  /** Whether a program runs here right now. */
  protected abstract get hasRunning(): boolean
  /** What fails in here ends only this process. Its job would else be found again each time, before those of all others. */
  private startJob(slot: number): Image | undefined {
    const { kernel } = this
    const job = kernel.takeJob(slot)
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
    try {
      return this.start(task, job)
    } catch (error) {
      if (error instanceof Condemned) throw error
      return this.failed(task, error)
    }
  }
  /** Something went wrong before `p` ran here. */
  private failed(p: Task, error: unknown): undefined {
    p.next = undefined
    this.conclude(p, error)
    const { image } = p
    if (!image) return void this.finish(p)
    image.spoiled = true
    this.vacate(image)
  }
  private start(task: Task, job: JobRequest): Image | undefined {
    const { kernel } = this
    const { slot } = task
    if (job.kind === Job.Begin) {
      const given = unpackStart(kernel.data(job.block, job.bytes))
      kernel.finishJob(slot)
      this.startCommand(task, given)
      return undefined
    }
    if (job.kind === Job.Thread) return this.takeThread(task, job)
    const file = job.module === NONE ? this.fileFor(slot) : undefined
    const program = file ? this.programs.in(file.key) : this.programs.get(job.module)
    if (!program) return this.cannotStart(task)
    const data = unpackState(kernel.data(job.block, job.bytes), task)
    if (job.kind === Job.Exec) {
      const [argv, environ] = unpack(data)
      kernel.finishJob(slot)
      task.argv = argv
      task.environ = environ
      task.next = program
      // It may have been one of several threads before.
      task.entry = undefined
      return file ? this.startFile(task, program, file) : this.launch(task)
    }
    const end = job.from + data.length
    const memory = kernel.memoryOf(slot)
    const pages = memory === NONE ? end / PAGE : kernel.memoryPages(memory)
    const image =
      memory === NONE ? this.second(program, task, pages) : this.onMemory(program, memory)
    // It has run before, so it did not fail to start, and an exit would be one that it never made.
    if (!image) return this.cannotStart(task, signaled(Signal.KILL))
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

  /**
   * A program without a number is read from the file that its process holds, unless this Worker has it already. The thread runs
   * in the memory of what the process was started from, so nothing else that is in the file by now will do.
   */
  private takeThread(p: Task, job: JobRequest): Image | undefined {
    const { kernel } = this
    kernel.finishJob(p.slot)
    const start = (program: Program | undefined): Image | undefined => {
      if (program?.failure) this.failureOf(program)
      return this.startThread(p, program, job)
    }
    if (job.module !== FOREIGN) return start(this.programs.get(job.module))
    const version = kernel.versionFor(p.slot)
    const file = this.fileFor(p.home)
    const known = file && this.programs.settledIn(file.keyAt(version))
    if (known || file?.version !== version) return start(known)
    const program = this.programs.in(file.key)
    return this.compileFor(p, program, file, () => start(program.toRun))
  }

  /** Find the first program of a command, bring and compile it, and then `launchCommand`. */
  protected abstract startCommand(p: Task, given: StartedAs): void
  /** `result` is what `exec` has answered for it, or the call before that. */
  protected launchCommand(p: Task, result: number): Image | undefined {
    if (p.moved) {
      this.forgetTask(p)
      return undefined
    }
    const isGone = this.calls.gone(p)
    if (result === GONE && !isGone) return this.launch(p)
    p.next = undefined
    if (!isGone) p.over = notStarted(-result)
    this.conclude(p, LEAVE)
    this.finish(p)
    return undefined
  }
  /** A call threw in the middle, and there is no program that would end by it. Answers what the call says instead. */
  protected brokenOff(error: unknown): number {
    this.abandonCall()
    this.options.diagnostic?.(`cannot begin a command: ${String(error)}\n`)
    return -reasonOf(error)
  }
  private cannotStart(p: Task, over = exited(CANNOT_START)): undefined {
    p.over = over
    this.finish(p)
  }

  /** The file that `slot` has open for its next program. */
  private fileFor(slot: number): ProgramFile | undefined {
    const { files, kernel, stat } = this
    const file = kernel.proc(slot, P.Program) - 1
    const handle = file === NONE ? 0 : kernel.fileWord(file, F.Target)
    const isOpen = handle !== 0 && files.fstat(handle, stat) === 0
    return isOpen ? new ProgramFile(files, handle, stat, this.budget) : undefined
  }
  /** The program before it, or its own once that has been read. */
  private closeFile(slot: number): void {
    if (this.kernel.proc(slot, P.Program) !== 0) this.kernel.closeProgram(slot)
  }
  private startFile(p: Task, program: Program, file: ProgramFile): Image | undefined {
    if (program.module) return this.launch(p)
    return this.compileFor(p, program, file, (errno) => this.startCompiled(p, program, errno))
  }
  /**
   * `start` something in `p` when its program is there and compiled, or can't be. `errno` says why its file could not be read,
   * or that there is no room. Answers its instance if that is at once.
   */
  protected abstract compileFor(
    p: Task,
    program: Program,
    file: ProgramFile,
    start: (errno: number) => Image | undefined,
  ): Image | undefined
  /** `p` need not wait any more, or somebody has ended it. `errno` says why its file could not be read, or that there is no room. */
  protected startCompiled(p: Task, program: Program, errno: number): Image | undefined {
    const next = program.toRun
    const why = errno || (next.module ? 0 : this.failureOf(program))
    p.next = undefined
    if (!this.calls.gone(p)) {
      if (why !== 0) return this.notLaunched(p, why)
      p.next = next
      return this.leaves(p, next) ? undefined : this.launch(p)
    }
    this.conclude(p, LEAVE)
    this.finish(p)
    return undefined
  }
  /** Whether another Worker has taken `p`. While its program was compiled, others may have begun to compute here. */
  private leaves(p: Task, program: Program): boolean {
    if (!program.module || program.id === NONE || !this.goesAway(p)) return false
    if (!this.send(p, program)) return false
    this.forgetTask(p)
    return true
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
    if (child.moved) {
      this.forgetTask(child)
      return child.pid
    }
    // It runs at once, on the stack of its parent, which computes nothing meanwhile.
    this.stopClock(p)
    this.started(child)
    this.startClock(p)
    return child.pid
  }
  private beginSpawn(p: Task, request: SpawnRequest): number {
    const { kernel, calls } = this
    // Load the program while there is no child to undo.
    const names = candidates(request)
    if (typeof names !== "number" && this.loaded(p, request, names) === BLOCK) return BLOCK
    const slot = kernel.fork(p.slot)
    if (slot < 0) return slot
    const child = this.child(p, slot)
    // Before anything can go wrong: whoever gives up the call has to find the child.
    p.preparing = { request, child, done: 0 }
    kernel.setProc(slot, P.Critical, 0)
    for (let signal = 1; signal <= MAX_SIGNAL; signal++)
      if (request.signalDefault & (1n << BigInt(signal - 1)))
        calls.signal(child, signal, SignalMode.DEFAULT)
    if (request.signalMask !== undefined)
      calls.setSignalMask(child, MaskChange.Set, request.signalMask)
    const errno = this.setPlace(child, request)
    if (errno < 0) this.giveUp(p, p.preparing)
    return errno
  }
  /** Gives a spawned child its session and its group, in the order of Linux's C libraries. 0, or why not. */
  private setPlace(child: Task, { beginsSession, group }: SpawnRequest): number {
    const session = beginsSession ? this.calls.setsid(child) : 0
    if (session < 0) return session
    return group === undefined ? 0 : this.calls.setpgid(child, 0, group)
  }
  /** Do what is left for the child. `GONE` when its program can start, `BLOCK` when `p` has to wait first, or why it cannot. */
  private prepare(p: Task, preparing: Preparing): number {
    this.calls.caller = p
    try {
      return this.actFor(preparing) || this.startChild(preparing)
    } finally {
      this.calls.caller = undefined
    }
  }
  /** 0 when all file actions of the child are done. */
  private actFor(preparing: Preparing): number {
    const { request, child } = preparing
    while (preparing.done < request.fileActions.length) {
      const result = this.calls.act(child, request.fileActions[preparing.done]!)
      if (result < 0) return result
      preparing.done++
    }
    return 0
  }
  /** The child looks for the file itself: what was done for it can have changed where that is. */
  private startChild({ request, child }: Preparing): number {
    const names = candidates(request)
    return typeof names === "number" ? names : this.exec(child, request, names)
  }
  private giveUp(p: Task, { child }: Preparing): void {
    p.preparing = undefined
    child.over = exited(CANNOT_START + 1)
    this.kernel.forgetChild(child.slot)
    this.finish(child)
  }
  /** Start the program of a spawned child while its parent's call is still running. */
  protected abstract started(child: Task): void
  /** Bring and compile the program that `request` means. `BLOCK` while that is under way. `exec` finds out again why there is none. */
  private loaded(p: Task, request: SpawnRequest, names: readonly string[]): number {
    const start = this.startOf(p, request, names)
    const waits = this.found(p, start) || this.prepared(p, start, start.program!)
    if (waits !== BLOCK) this.endStart(p)
    return waits
  }

  /** Whether an image stands captured in a fork. */
  protected captured(image: Image): boolean {
    // Only a program that can fork is asked, and none can that nobody vouches for.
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

/** One copy for all Workers. */
function shared(bytes: Uint8Array): Uint8Array {
  const all = new Uint8Array(new SharedArrayBuffer(bytes.length))
  all.set(bytes)
  return all
}
/** Why the browser doesn't take a program. A download that failed is a `TypeError`, and an import that nobody has a `LinkError`. */
function reasonOf(error: unknown): number {
  const { CompileError, LinkError } = WebAssembly
  if (error instanceof CompileError || error instanceof LinkError) return ENOEXEC
  return error instanceof TypeError ? Errno.IO : ENOMEM
}
