/**
 * What every Worker does with programs: compile and start them, lend an instance to a forked child, and
 * give it back. How a program waits is the business of `suspend-host.ts` and `lane/lane-host.ts`.
 */
import { makeTask, type Preparing, type Task, type ThreadEntry } from "./task/task.ts"
import { actAll, findCutOff, type Lifecycle } from "./task/spawn.ts"
import { BLOCK, type ExecRequest, GONE, type SpawnRequest } from "../abi/calls.ts"
import { candidates } from "../abi/exec-request.ts"
import { causeOf, clearSeat, type Entrance, type Placement } from "../abi/placement.ts"
import { LEAVE } from "../abi/trap.ts"
import { EAGAIN, ENOEXEC, ENOMEM, ENOSYS } from "../abi/wire.ts"
import { type StartedAs, unpackStart } from "./start-request.ts"
import { alarmOf } from "../tables/alarms.ts"
import { type RustCore, TIME_UNITS } from "../core.ts"
import type { JobRequest } from "../tables/process.ts"
import {
  exited,
  F,
  FileKind,
  Job,
  LEAVING,
  NONE,
  P,
  ProcState,
  Signal,
  signaled,
  THREAD_OVER,
  wasSignaled,
} from "../tables/layout.ts"
import type { Binding, WorkerCalls, WorkerKernel } from "./task/binding.ts"
import { Unfinished } from "./task/unfinished.ts"
import { isBeginning } from "../tables/apps.ts"
import { notStarted } from "../abi/child-status.ts"
import { page } from "../graphics/questions.ts"
import type { KnownMemory, SharedImages } from "./shared-images.ts"
import { compileNow, isProgramRefusal } from "./compile.ts"
import { type Callers, callersNow, copiesIn, ForkMap } from "./fork-stack.ts"
import { forkErrno, mayForkLater } from "./fork-errno.ts"
import {
  adopt,
  arenaOf,
  type Compiled,
  type CompiledFile,
  compiledOf,
  copyMemory,
  type Exports,
  forget,
  type Image,
  instantiate,
  heldBy,
  isCaptured,
  makeForkable,
  makePlace,
  observePrograms,
  PAGE,
  pagesOf,
  type Program,
  restore,
  rewind,
  rootsOf,
  save,
  type Snapshot,
  whole,
  wholeFrom,
} from "./program.ts"
import { pack, packState, unpack, unpackState } from "./hand-over.ts"
import { compileAhead, type Lent, type ProgramFile, worked } from "./program-file.ts"
import { KnownPrograms } from "./known-programs.ts"
import { ProgramFinder, Starting } from "./starting.ts"
import { comesBack } from "./instances/kept-back.ts"
import { Instances } from "./instances/instances.ts"
import { MappedMemories } from "./instances/mapped-memories.ts"
import type { MemoryBudget, Waiting } from "./instances/memory-budget.ts"
import { reasonOf } from "./instances/refusal.ts"
import { Room } from "./instances/room.ts"
import { type Copies, type Counters, type Forking, type HostOptions, Spread } from "./options.ts"
import { forkInside, PackedError, strangerProblem } from "./packed.ts"
import type { Slots } from "./instances/slots.ts"
import { traced } from "./traced.ts"
import type { SystemImage } from "../late/system-image.ts"
import { FOREIGN } from "../late/vouched.ts"
import { abandonCall, cleanUpAfter } from "../calls/cut-off.ts"

const FAULT_STATUS = 1
const CANNOT_START = 126
type JobKind = Pick<JobRequest, "kind" | "value" | "arena" | "from">
/** Where the threads of a program begin, when it can have some. */
const threadRootOf = ({ exports }: Image): Exports["wasi_thread_start"] =>
  exports.__waffle_thread ?? exports.wasi_thread_start
const START: JobKind = { kind: Job.Exec, value: 0, arena: 0, from: 0 }

const MANY_LOOKS = 100
/** Other Workers start the threads of a program from outside from its file, so the process holds that open. Only a job gives it one. */
const keepsFile = ({ id, shared }: Program): boolean => id === NONE && shared
/** Whether all is here that a Worker needs of a program for a job of this kind, as it says in the tables with `addModule`. */
function hasAllFor(program: Program, kind: Job): boolean {
  if (kind === Job.Resume) return program.companions.length > 0
  return kind === Job.ResumeWhole ? program.isWhole : program.module !== undefined
}
/** What another Worker must have to go on with a process of `program` that this one has captured. */
export const resumeJob = ({ isWhole }: Program): Job => (isWhole ? Job.ResumeWhole : Job.Resume)
export const mapOf = (program: Program): ForkMap =>
  (program.forkMap ??= new ForkMap(program.module!))

/** What a file turned out to be, and that compiled unless it was already. */
interface Made {
  readonly is: Program
  readonly compiled: Compiled | undefined
  /** For the page, when copies of its functions may have to be made from them. */
  readonly bytes?: Uint8Array | undefined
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
    returned: 0,
    taken: 0,
    takenMs: 0,
    takenMostMs: 0,
    starved: 0,
    threads: 0,
    unforeseen: 0,
  }
  readonly calls: WorkerCalls
  readonly kernel: WorkerKernel
  readonly files: Binding["files"]
  readonly instances: Instances
  protected readonly budget: MemoryBudget
  protected readonly room: Room
  readonly slots: Slots
  readonly shared: SharedImages
  readonly core: RustCore
  /** What the programs here have mapped, when their memory changes hands. */
  readonly mappings: MappedMemories
  readonly meteredCalls: number
  protected readonly tasks = new Map<number, Task>()
  readonly programs: KnownPrograms
  protected readonly spread: Spread
  protected readonly stopObserving: (retired: boolean) => void
  protected readonly finder: ProgramFinder
  protected abstract readonly placement: Placement<Task>
  protected abstract readonly entrance: Entrance | undefined

  constructor(
    binding: Binding,
    readonly image: SystemImage,
    protected readonly options: HostOptions,
  ) {
    this.meteredCalls = options.meteredCalls ?? 256
    this.programs = new KnownPrograms(image)
    this.spread = options.spread ?? Spread.BUSY
    const { kernel, files, core } = binding
    this.kernel = kernel
    this.files = files
    this.core = core
    this.instances = new Instances(
      kernel,
      options,
      this.counters,
      (program, given, memory) =>
        instantiate(
          program,
          makePlace(program, this.calls, this.placement, this.core, memory, this.mappings.programs),
          this.entrance,
          given,
        ),
      () => this.entrance !== undefined,
    )
    this.budget = this.instances.budget
    this.slots = this.instances.slots
    this.shared = this.instances.shared
    this.room = new Room(kernel, this.instances, options.diagnostic)
    files.questions.tell = options.want
    this.stopObserving = observePrograms(
      (what) => kernel.doing(what),
      (pages) => this.budget.count(pages),
    )
    const calls = binding.calls(image, this)
    this.calls = options.trace ? traced(calls, kernel.worker, options.trace) : calls
    this.finder = new ProgramFinder(
      this.calls,
      this.programs,
      this.budget,
      options.elsewhere?.(this.calls),
      // It has no number by which another Worker could know it.
      (p, program) => program.id === NONE && this.startsApart(p, program),
      (program, why) => this.tellRefused(program, why),
    )
    core.onMeasure = (slot) => {
      const p = this.tasks.get(slot)
      if (p) this.stopClock(p)
    }
    core.readFrom(image)
    const { room, budget } = this
    const alone = (waiting: Image): boolean => this.alone(waiting)
    const around = { kernel, core, room, budget, alone, diagnostic: options.diagnostic }
    this.mappings = new MappedMemories(around, options.mappings?.(this))
  }

  /** Before the first instruction of `program`, however it was started. */
  protected hasBegun(slot: number, program: Program): void {
    const { kernel } = this
    const errno = program.asksFolders ? kernel.changes.openRoot(slot) : 0
    if (errno !== 0) this.options.diagnostic?.(`${program.name} finds no files: errno ${-errno}\n`)
    if (isBeginning(kernel, slot)) kernel.changes.hasBegun(slot)
  }
  abstract tick(p: Task): number
  abstract forkCall(p: Task, record: number): Promise<number>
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
    const program = this.programs.of(compiled.id)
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
  /** Compile a program by its name in the system image. */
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
  /** It has ended or goes on. When nobody else waits for the program, what is under way for it may never come to an end, so the next one begins anew. */
  private waitNoMore({ slot, awaited }: Task): void {
    if (!awaited?.waiting.includes(slot)) return
    awaited.waiting = awaited.waiting.filter((other) => other !== slot)
    if (awaited.work && awaited.waiting.length === 0) this.cancelWork(awaited)
  }
  /** Nobody hears what comes of it. */
  private cancelWork(program: Program): void {
    program.work?.abort()
    this.programs.endWork(program)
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
    this.programs.endWork(program)
    this.wakeWaiting(program)
  }
  /** Compile without waiting for it. The bytes stay as they are. Whoever waits looks for the program again, and may find the original then. */
  protected load(program: Program, bytes: Uint8Array, fail?: (error: unknown) => void): void {
    // Async, so that a copy for which there is no memory fails like the rest, after whoever asks has begun to wait.
    this.loadWith(program, async (signal) => this.identify(program, bytes.slice(), signal), fail)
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
      ({ is, compiled, bytes }) => {
        if (is !== program) program.same = is
        if (compiled) this.compiled(is, compiled, bytes)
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
    // Before the bytes go to another Worker, which leaves none here.
    const problem = is.id === NONE ? strangerProblem(source) : undefined
    const compiled = await this.options
      .compile(is.id, source, this.options.checked, signal)
      .catch((error: unknown) => {
        // When there was no memory or no Worker for it, it may work the next time.
        throw problem && error instanceof WebAssembly.CompileError
          ? new PackedError(problem)
          : error
      })
    // The image has the bytes of its own programs. Another file may have changed when the first fork comes.
    const mayNeedThem = compiled.fork !== undefined && is.id >= this.image.entries.length
    return { is, compiled, bytes: mayNeedThem ? source : undefined }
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
  private tellRefused({ name }: Program, why: unknown): void {
    this.options.diagnostic?.(`cannot compile ${name}: ${String(why)}\n`)
    if (why instanceof PackedError) this.options.complain?.(why.message)
  }
  /** Not when the program is wrong but when there was no memory or no Worker for it, it may work the next time. */
  private refuse(program: Program, error: unknown): void {
    this.tellRefused(program, error)
    program.failure = reasonOf(error)
  }
  /** Tells why a program cannot run. */
  protected failureOf(program: Program): number {
    const { failure } = program
    if (failure !== ENOEXEC) program.failure = 0
    return failure
  }
  protected compiled(program: Program, compiled: Compiled, bytes?: Uint8Array): void {
    if (program.module) return
    this.ready(program, compiled)
    if (program.id !== NONE) this.options.share?.(compiled, bytes)
    // Its threads are about to start in other Workers. Without this each of those would prepare it again.
    else if (program.shared) this.options.shareFile?.({ key: program.name, compiled })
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
  /** A start retries a failed preload. Only a file known to be incompatible keeps its refusal for this version. */
  private preloadFailed(program: Program, error: unknown): void {
    this.tellRefused(program, error)
    if (program.id === NONE && isProgramRefusal(error)) program.failure = ENOEXEC
  }
  /** Compile a program of the system image before anybody asks for it. */
  preload(name: string | number): Promise<void> {
    const id =
      typeof name === "number" ? name : this.image.entries.findIndex((entry) => entry.name === name)
    const program = this.programs.of(id)
    if (program.module) return Promise.resolve()
    this.load(program, this.image.bytesOf(id), (error) => this.preloadFailed(program, error))
    return worked(program)
  }
  /** The other Workers hear of the program in this file, if it could be compiled. */
  async compileAhead(path: string): Promise<void> {
    const { files, budget, programs, core } = this
    if (this.kernel.mutex.holder !== 0) return
    const load = (program: Program, lent: Lent): void =>
      this.loadFile(program, lent, (error) => this.preloadFailed(program, error))
    const file = await compileAhead({ files, budget, programs, load, core }, path)
    if (file) this.options.shareFile?.(file)
  }
  /** `BLOCK` while the program is compiled, for a host whose programs can suspend. */
  protected abstract await(p: Task, program: Program, bytes: () => Uint8Array): number

  /** Bind an image to a process and make its signal handlers callable. */
  protected occupy(image: Image, p: Task): void {
    const { seat, guest, beside } = image.place
    seat.proc = p
    guest.follow()
    if (!seat.enter) beside?.enter(p.slot)
    p.image = image
    if (seat.dispatch) return
    const dispatch = image.exports.__waffle_signal_dispatch
    if (dispatch) seat.dispatch = this.dispatcher(image, dispatch)
  }
  protected abstract dispatcher(
    image: Image,
    dispatch: () => number,
  ): () => number | Promise<number>

  /** An instance for the program that `p` has become. Undefined when there is none, or not yet. */
  protected launch(p: Task): Image | undefined {
    const program = p.next!
    if (!keepsFile(program)) this.closeFile(p.slot)
    const at: Waiting = { rounds: undefined }
    return this.launched(p, program, at, this.room.toGoOn(p, program, at))
  }
  /** `errno` is what `Room.toGoOn` has just answered. */
  private launched(p: Task, program: Program, at: Waiting, errno: number): Image | undefined {
    if (errno === BLOCK) return this.launchWithRoom(p, program, at)
    if (errno !== 0) return this.notLaunched(p, -errno)
    return this.startIn(this.room.take(p, program)!, p)
  }
  /** Starts the program that `p` has become in `image`. */
  private startIn(image: Image, p: Task): Image {
    p.next = undefined
    image.start = image.main
    this.occupy(image, p)
    this.hasBegun(p.slot, image.program)
    return image
  }
  /** `Room.toGoOn` has just answered `BLOCK` for `p`. Starts it once there is room for its program, or ends it when none comes. */
  protected abstract launchWithRoom(p: Task, program: Program, at: Waiting): undefined
  /** The same for a saved process of another Worker. */
  protected abstract goOnWithRoom(program: Program, saved: Snapshot, at: Waiting): undefined
  /** The program before it is gone, so only a command of the page can still say why. */
  private notLaunched(p: Task, errno: number): undefined {
    p.next = undefined
    p.over = isBeginning(this.kernel, p.slot) ? notStarted(errno) : signaled(Signal.KILL)
    this.finish(p)
  }

  // Threads

  spawnThread(p: Task, argument: number): number {
    const { image, home } = p
    if (!image || image.number === NONE || !this.alone(image)) return -EAGAIN
    const { id, name } = image.program
    // One without a number is only in the file that the process holds, and not even there once somebody has written to it. On Linux nobody could have.
    const file = id === NONE ? this.finder.openFor(p, home) : undefined
    if (id === NONE && file?.key !== name) return -EAGAIN
    p.threaded = true
    const module = id === NONE ? FOREIGN : id
    const thread = this.kernel.changes.spawnThread(p.slot, module, argument, file?.version ?? 0n)
    if (this.kernel.queued > 0) this.missed()
    return thread
  }
  /** Says that a thread runs no code of its program, so that another one may copy their memory, and its parent hear of a stop. */
  protected standStill(p: Task): void {
    this.kernel.changes.setRunning(p.slot, false)
    this.tellStill(p)
  }
  /** Whoever waits until the threads of `p` stand still looks again. */
  protected tellStill(p: Task): void {
    const { kernel } = this
    const seen = kernel.parkedAt
    kernel.stoodStill(p.slot)
    kernel.parkedAt = seen
  }
  /**
   * Says that the thread runs, and then looks whether it may. Who holds the threads or stops them does it the other way
   * around, so one of the two always sees the other.
   */
  protected mayRun(p: Task): boolean {
    const { kernel } = this
    kernel.changes.setRunning(p.slot, true)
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
    while (!kernel.changes.holdThreads(p.slot)) {
      while (!this.mayRun(p)) yield
      if (this.calls.gone(p)) return
    }
    while (!kernel.areHeld(p.slot) && !this.calls.gone(p)) yield
  }
  cpuTime(p: Task, all: boolean): number {
    this.stopClock(p)
    return this.kernel.changes.runTime(p.slot, all)
  }
  protected startClock(p: Task): void {
    this.kernel.changes.wakesUp(p.slot)
    p.since = performance.now()
  }
  protected stopClock(p: Task): void {
    const now = performance.now()
    const more = now - p.since
    p.ran += more
    p.since = now
    const pages = p.image ? pagesOf(p.image) : NONE
    this.kernel.ran(p.slot, Math.floor(p.ran * TIME_UNITS), more, pages)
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
        return this.beginThread(p, this.instances.onShared(program, this.shared.get(from)), p.entry)
      }
      p.over = this.kernel.exitOf(p.slot)
    } catch (error) {
      this.options.diagnostic?.(`no thread of process ${p.home}: ${String(error)}\n`)
      p.over = signaled(Signal.KILL)
    }
    this.finish(p)
    return undefined
  }
  protected beginThread(p: Task, image: Image, { number, argument }: ThreadEntry): Image {
    const run = threadRootOf(image)!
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
    if (lender) this.room.passMemory(p, lender.proc)
    else this.shared.release(image, p.slot)
  }

  // What a program did when it left its instance

  /** The status it ended with, when it did. `error` is what it threw, or undefined when it returned. */
  protected outcome(image: Image, error: unknown): void {
    const p = image.place.seat.proc
    if (error !== undefined && error !== LEAVE) image.spoiled = true
    image.place.seat.enter?.()
    this.conclude(p, causeOf(image.place.seat, error))
  }
  /** The program of `p` is no longer in any call. `error` as in `outcome`. */
  protected conclude(p: Task, error: unknown): void {
    cleanUpAfter(this, error)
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
    this.endStarts(p)
    this.room.drop(p)
    this.waitNoMore(p)
    this.tasks.delete(p.slot)
    this.kernel.changes.setLoad(this.tasks.size)
    this.mappings.ends(p.slot)
    this.kernel.end(p.slot, p.over!)
    this.mappings.sweep()
    page.programEnded(p)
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
    if (!lender) this.instances.give(image)
    if (p.over !== undefined) this.finish(p)
    else if (p.moved) this.forgetTask(p)
    return { p, lender }
  }
  protected forgetTask(p: Task): void {
    this.endStarts(p)
    this.room.leave(p)
    this.tasks.delete(p.slot)
    this.kernel.changes.setLoad(this.tasks.size)
  }
  protected nextLender(lenders: Snapshot[]): Snapshot | undefined {
    for (;;) {
      const lender = lenders.pop()
      if (!lender || !this.calls.gone(lender.proc)) return lender
      this.bury(lender, lenders)
    }
  }
  /**
   * Take away the processes that do not have to wait until the one in `image` has left it. `vfork` parents do. The last of them has
   * what it needs to go on with its mappings elsewhere. There is none when they can't be parted now.
   */
  protected free(image: Image): Snapshot[] {
    const { lenders } = image
    const free = lenders.splice(0, lenders.findLastIndex(({ shared }) => !shared) + 1)
    const holder = image.place.seat.proc
    for (let lender = this.nextLender(free); lender; lender = this.nextLender(free)) {
      free.push(lender)
      if (this.mappings.part(image, holder, lender.proc)) return free
      // The kernel ends one for which there is no room. Then the next one gets the chance.
      if (this.calls.gone(lender.proc)) continue
      lenders.unshift(...free)
      return []
    }
    return free
  }
  /** It was killed while its child had its instance. What it had goes to the nearest of `lenders`, which wait behind it. */
  protected bury(lender: Snapshot, lenders: Snapshot[]): void {
    const next = lenders.at(-1)
    if (next) this.room.inherit(lender.proc, next.proc)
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
  // Shared mappings

  /** As `MappedMemories.beforeMapping`. */
  beforeMapping(p: Task): number {
    return this.mappings.beforeMapping(p)
  }
  protected arrives(image: Image): Promise<void> | undefined {
    return this.mappings?.arrives(image)
  }
  /** `error` as in `outcome`. */
  protected departs(image: Image, error: unknown): Promise<void> | undefined {
    return this.mappings.departs(image, error)
  }

  // Fork

  forkReserve(p: Task): number {
    const result = this.mayFork(p)
    if (result === BLOCK) return result
    p.callers = undefined
    // A Worker that asks for memory wakes it too, and then it may hear something else than what it has waited for.
    this.waitNoMore(p)
    return result
  }
  private mayFork(p: Task): number {
    const image = p.image!
    const { program } = image
    // First, because whatever this fork hears, the next one must not hear of it.
    const failure = this.takeForkFailure(program, p)
    if (this.kernel.isFull) return -EAGAIN
    // Its stack is not under this call any more when the call is made again after a wait.
    if (!program.isWhole) p.callers ??= this.lookAtStack(image)
    const isCovered = this.coversCallers(program, p)
    if (!isCovered) return failure === 0 ? this.awaitCompanion(p, program) : -failure
    const errno = this.roomToFork(p, image)
    if (errno !== 0) return errno
    if (this.getsCopies(image)) return 0
    this.room.drop(p)
    return -ENOMEM
  }
  protected roomToFork(p: Task, image: Image): number {
    return this.lendsMemory(p) ? 0 : this.room.toFork(p, image, this.forksApart(p))
  }
  /** Its next child borrows its memory. One of a signal handler, or beside other threads, always gets its own, see `copyApart`. */
  private lendsMemory(p: Task): boolean {
    return p.borrowed && !this.forksApart(p)
  }
  /**
   * 0 when `p` can have a child that begins in the program's entrance for threads, `BLOCK`, or why it can't. Nothing of the program is
   * rewritten for that, so none of its copies are needed. Its memory is only read, so it may be one that `p` has borrowed.
   */
  protected mayForkCall(p: Task): number {
    const image = p.image!
    // What the child inherits would keep its signals back until the end of a handler that only its parent is in.
    if (p.handlers > 0 || !threadRootOf(image)) return -ENOSYS
    return this.room.toFork(p, image, true)
  }
  private forksApart({ handlers, slot }: Task): boolean {
    return handlers > 0 || this.kernel.hasThreads(slot)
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
      !mapOf(program).coversSaved(place.guest.all, arenaOf(image), program.copies)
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
  /** `BLOCK` while the program's companion is made, for a host whose programs can suspend. */
  protected abstract awaitCompanion(p: Task, program: Program): number
  protected loadCompanion(program: Program): void {
    const file = program.companions.length
    const { mutex } = this.kernel
    const forking = {
      id: program.id,
      module: program.module!,
      bytes: () => this.bytesOf(program),
    }
    void this.workOn(
      program,
      (signal) =>
        this.budget.roomToMake(
          () => this.makeCopies(forking, file, signal),
          // What is loaded ahead takes nothing from others. Who begins to wait meanwhile is a reason to go on.
          () => !signal.aborted && program.waiting.length > 0 && !mutex.isRetired,
          mayForkLater,
        ),
      (copies) => this.gotCopies(program, copies),
      (error) => this.noCompanion(program, error),
    )
  }
  private async makeCopies(program: Forking, file: number, signal: AbortSignal): Promise<Copies> {
    let isMade = true
    try {
      const copies = await this.options.companion(program, file, signal)
      isMade = copies.hasAll
      return copies
    } catch (error) {
      // The next one that it refuses could be a parent that waits for its child. That has to hear of it before it forks.
      if (mayForkLater(error)) this.instances.hasRefused()
      throw error
    } finally {
      // The tool had a memory for it, or perhaps had one.
      if (isMade) this.slots.leftBehind()
    }
  }
  /** Only a program with a number can fork. */
  private bytesOf({ id }: Program): Uint8Array<ArrayBuffer> | undefined {
    return id < this.image.entries.length ? this.image.bytesOf(id).slice() : undefined
  }
  private gotCopies(program: Program, { module: copies, hasAll }: Copies): void {
    const all = program.companions.concat(copies)
    this.canFork(program, all, hasAll ? all.length : program.fork!.files)
    const { companions } = program
    if (program.id !== NONE) this.options.share?.({ ...compiledOf(program), companions })
  }
  protected noCompanion(program: Program, error: unknown): void {
    // Another Worker has made them meanwhile.
    if (program.isWhole) return
    this.options.diagnostic?.(`${program.name} cannot fork: ${String(error)}\n`)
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
    const isMore = companions.length > own.length
    // The other one may have made all of them, instead of the part that is here.
    if (!isMore && companions.length !== fork.files) return
    if (isMore) this.canFork(program, companions, fork.files)
    else this.canFork(program, own.concat(companions), own.length + companions.length)
    // What is under way here is for one of these. Whoever waits looks again what is still missing, and that has tries of its own.
    this.cancelWork(program)
    this.wakeWaiting(program)
  }
  /** `files`: with so many modules it has all copies. */
  private canFork(
    program: Program,
    companions: readonly WebAssembly.Module[],
    files: number,
  ): void {
    program.companions = companions
    program.fork = { ...program.fork!, files }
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
    parent.borrowed = false
    if (!saved) return this.forkFailed(image, parent, -ENOMEM)
    this.budget.count(heldBy(saved))
    const slot = this.kernel.fork(parent.slot)
    if (slot < 0) {
      this.release(saved)
      return this.forkFailed(image, parent, slot)
    }
    const { program } = image
    const child = this.child(parent, slot)
    parent.forkResult = child.pid
    if (!this.room.isKeptFor(saved, image)) {
      this.undo(child)
      this.release(saved)
      return this.forkFailed(image, parent, -ENOMEM)
    }
    // A parent that has reserved an instance here goes on in that, and there may be none for its child elsewhere.
    const mayLeave =
      !saved.shared && !this.room.has(parent) && this.mayQueue(parent, program, resumeJob(program))
    // When it stays after all, it has the rows of its parent and the kernel forgets those that it would have needed.
    const send = (): boolean =>
      this.mappings.part(image, parent, child) &&
      this.sendCaptured(program, { ...saved, proc: child }, true)
    if (mayLeave && this.room.sends(parent, child, send)) {
      this.room.drop(parent)
      return rewind(image, saved.arena, parent.entry, this.entrance)
    }
    this.room.passMemory(parent, child)
    parent.image = undefined
    parent.lentIn = this.counters.turns
    parent.waitsBelow = 0
    image.lenders.push(saved)
    this.occupy(image, child)
    rewind(image, saved.arena, child.entry, this.entrance)
  }
  /** There is no room for the fork that has made `child`, and its parent hears that instead. */
  private undo(child: Task): void {
    child.over = signaled(Signal.KILL)
    this.kernel.changes.forgetChild(child.slot)
    this.finish(child)
  }
  protected forkFailed(image: Image, parent: Task, result: number): void {
    this.room.drop(parent)
    parent.forkResult = result
    rewind(image, arenaOf(image), parent.entry, this.entrance)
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
    if (slot < 0) {
      this.room.drop(parent)
      return undefined
    }
    const child = this.child(parent, slot)
    if (!this.mappings.part(image, parent, child)) {
      this.undo(child)
      this.room.drop(parent)
      parent.forkResult = -EAGAIN
      return undefined
    }
    const pages = pagesOf(image)
    const { program } = image
    const copy =
      this.room.take(parent, program, pages) ?? this.room.toCopy(parent, child, program, pages)
    if (!copy) {
      this.undo(child)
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
    return child
  }
  protected adoptTask(slot: number): Task {
    const { kernel } = this
    const home = kernel.proc(slot, P.Home)
    const task = makeTask(slot, kernel.proc(home, P.Pid), home, kernel.proc(slot, P.Thread))
    task.ran = kernel.timeOf(slot) / TIME_UNITS
    task.alarm = alarmOf(kernel, slot)
    this.startClock(task)
    this.tasks.set(slot, task)
    this.files.greet(slot)
    this.kernel.changes.setLoad(this.tasks.size)
    return task
  }
  /** An instance on a memory that already has what the process needs. */
  private onMemory(program: Program, memory: number): Image | undefined {
    try {
      return this.instances.goingOn(program, this.shared.get(memory))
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
        this.outcome(image, error)
        clearSeat(image.place.seat)
        lender.proc.image = undefined
        if (image.lenders.length > 0) this.returnMemory(image, lender.proc)
        this.finish(lender.proc)
      }
    }
    this.instances.give(image)
    return undefined
  }
  /** A `vfork` parent with a copy of the memory that it shared with its child. */
  protected detached(image: Image, lender: Snapshot): Snapshot {
    const all = whole(image, lender)
    this.budget.count(heldBy(all) - heldBy(lender))
    return all
  }
  /** Put a saved process back into an instance. */
  protected resume(image: Image, snapshot: Snapshot): Image {
    this.room.drop(snapshot.proc)
    this.occupy(image, snapshot.proc)
    try {
      this.mappings.keepShared(image, snapshot)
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
    const result = this.finder.find(p, start) || this.startFound(p, start, start.program!)
    if (result === GONE) this.endStarts(p)
    else if (result !== BLOCK) this.endStart(p)
    return result
  }
  /** The start that this call has begun, or a new one. A signal handler may have left the call before. */
  private startOf(p: Task, asked: ExecRequest, names: readonly string[]): Starting {
    if (p.starting?.asked === asked) return p.starting
    this.endStart(p)
    const { slot } = this.calls.caller ?? p
    return (p.starting = new Starting(asked, names, new Unfinished(slot)))
  }
  protected endStart(p: Task): void {
    p.starting?.close()
    p.starting = undefined
  }
  /** Also those of the calls whose handler has started another program, or has ended this one. */
  private endStarts(p: Task): void {
    this.endStart(p)
    for (const start of p.startsAside.splice(0)) start?.close()
  }
  private startFound(p: Task, start: Starting, program: Program): number {
    // The Worker that answers lanes compiles it.
    if (start.hasAdapter) return this.startApart(p, start, program)
    const early = this.earlyImage(p, program)
    if (early) {
      const refused = this.finder.checkWhole(program, early)
      if (refused) return refused
      // Even when there is nothing. While it waited here for the compiler, its parent would need a memory too, and end without one.
      this.keepBack(p, program)
      return this.become(p, start, program)
    }
    const waits = this.prepared(p, start, program)
    if (waits !== 0) return waits
    const next = start.program!
    if (!next.module) return -this.failureOf(next)
    if (this.startsApart(p, next)) return this.startApart(p, start, next)
    return this.makeRoom(p, start, next) || this.become(p, start, next)
  }
  /** 0 when there is room for `program`, here or where it starts, or `BLOCK`. Whoever asks can still hear that there is none. */
  private makeRoom(p: Task, start: Starting, program: Program): number {
    const canComeBack =
      this.isTaken(p, program) &&
      this.room.fitsElsewhere(p, program) &&
      this.canComeBack(p, program)
    start.keepsBack(canComeBack)
    return canComeBack ? 0 : this.room.toBecome(p, program, this.calls.caller ?? p, start)
  }
  /** Whether enough is kept back here for `program` to begin after all when the Worker that takes `p` gets no memory. */
  private canComeBack(p: Task, program: Program): boolean {
    return this.keepBack(p, program) === undefined
  }
  /** Or why there is too little. */
  private keepBack(p: Task, program: Program): unknown {
    if (!this.takesBack(program)) return undefined
    return this.slots.keepBack(program, p, () => this.isStarting(p))
  }
  /** Whether `program` comes back here when the Worker that takes it gets no memory, so that something has to be kept back for it. */
  protected takesBack(program: Program): boolean {
    return comesBack(program)
  }
  /** Whether the next program of `p` has not begun. It is on its way to another Worker, or waits here until it can. */
  private isStarting({ home, pid, starting }: Task): boolean {
    const { kernel } = this
    if (kernel.proc(home, P.Pid) !== pid) return false
    const state: ProcState = kernel.proc(home, P.State)
    const isThere = state === ProcState.Running || state === ProcState.Ready
    if (!isThere) return false
    if (starting || this.tasks.get(home)?.next) return true
    // The core sets the job before it clears the other.
    return kernel.proc(home, P.After) !== Job.None || kernel.proc(home, P.Job) !== Job.None
  }
  /** Whether another Worker takes `p` to start `program` there. */
  private isTaken(p: Task, program: Program): boolean {
    if (program.id === NONE || !this.goesAway(p)) return false
    const { kind } = START
    return this.mayQueue(p, program, kind) || this.kernel.hasIdleWorker(program.id, kind)
  }
  /** 0 when `program` is compiled or can't be. `BLOCK` until then, or why its file can't be read. */
  protected prepared(p: Task, { file }: Pick<Starting, "file">, program: Program): number {
    if (program.module || program.failure) return 0
    const asker = this.calls.caller ?? p
    // Only a program without a number is compiled from its file.
    if (program.id === NONE && !program.work) return this.compileFile(asker, program, file!)
    // Its bytes are in the image, or with the compiler already.
    file?.forget()
    if (program.work || this.image.vouched.hasModule(program.id))
      return this.waitFor(asker, program)
    return this.await(asker, program, () => this.image.bytesOf(program.id))
  }
  /** `BLOCK` while `program` is read and compiled, or why it can't be read. */
  protected compileFile(p: Task, program: Program, file: ProgramFile): number {
    const bytes = file.readAll(p)
    if (typeof bytes === "number") return bytes
    this.loadFile(program, file.lend())
    return this.waitFor(p, program)
  }
  private startsApart(p: Task, program: Program): boolean {
    return this.kernel.hasThreads(p.slot) || this.mustLeave(p, program) || keepsFile(program)
  }
  private become(p: Task, { request, name, canComeBack }: Starting, program: Program): number {
    if (p.image) this.mappings.isReplaced(p.image)
    this.counters.execs++
    this.files.questions.forget(p.slot)
    p.argv = request.argv
    p.environ = request.environ
    const path = this.absolute(p, request.executable)
    // The path can lead through a descriptor that closes with this program.
    this.kernel.changes.runs(p.slot, { path, args: request.argv.bytes, name })
    // Before its descriptors close, because a file that nobody has mapped any more may go with the last of them.
    if (p.image) this.returnMemory(p.image, p)
    this.kernel.prepareExec(p.slot)
    this.mappings.sweep()
    p.entry = undefined
    p.threaded = false
    // Another thread may have left it the alarm since it last looked, and with one thread nobody looks again.
    p.alarm = alarmOf(this.kernel, p.slot)
    const stays = this.room.has(p)
    if (!stays && program.module) this.room.makeWay(p, program)
    if (stays || program.id === NONE || !this.goesAway(p) || !this.send(p, program, canComeBack))
      p.next = program
    return GONE
  }
  /**
   * Only a cold program of the system image may take over before compilation. Its bytes are here, so we can
   * check its imports before the parent gets the instance back. A file elsewhere may still fail to load.
   */
  private earlyImage(p: Task, program: Program): Uint8Array | undefined {
    const isInImage = program.id !== NONE && program.id < this.image.entries.length
    if (program.module || program.failure || !isInImage) return undefined
    if (!this.room.isAmpleFor(p)) return undefined
    if (this.kernel.hasThreads(p.slot) || !p.image || p.image.lenders.length === 0) return undefined
    const source = this.image.bytesOf(program.id)
    return this.compilesLater(source) ? source : undefined
  }
  /** Whether a process can be there without an instance while its program is compiled, and whether that takes long. */
  protected compilesLater(_bytes: Uint8Array): boolean {
    return false
  }
  /** Its links are not followed. Whoever asks for the name does that. */
  private absolute(p: Task, path: string): string {
    if (path.charCodeAt(0) === 47) return path
    return `${this.calls.getcwd(p)}/${path}`
  }
  /** Whether `program` cannot start in this Worker. */
  protected mustLeave(_p: Task, program: Program): boolean {
    return !program.module
  }
  /** Let another Worker start `program`, because this one can't, or because the other threads of `p` have to leave theirs first. */
  private startApart(p: Task, start: Starting, program: Program): number {
    const { kernel } = this
    const { request, name, file, hasAdapter } = start
    const { executable, argv, environ } = request
    // What a program behind a lane has doesn't count.
    const waits = hasAdapter
      ? 0
      : this.room.toBecomeElsewhere(p, program, this.calls.caller ?? p, start, () =>
          this.keepBack(p, program),
        )
    if (waits !== 0) return waits
    const only = hasAdapter ? kernel.bell!.worker : this.onlyIn(p, program)
    // The next program goes on with the time that this thread has run until now.
    this.stopClock(p)
    // Whatever can fail comes before the old program is gone. Another Worker reads a program from the file that this one has open.
    // Even for a known module the lane needs the open file to identify its adapter.
    const module = hasAdapter ? NONE : program.id
    const errno = module === NONE ? file!.contents.keep(p.slot) : 0
    if (errno < 0) return errno
    const path = this.absolute(p, executable)
    // The Worker of a program with an adapter can't take it from the tables, where the core keeps the path of the file.
    const strings = pack(argv, environ, hasAdapter ? path : "")
    // Until the process has the file and these, they belong to the thread that asks, and end with its Worker.
    // For one with an adapter nothing is kept back here, though it can have a number.
    const kind = hasAdapter ? START : this.startJobOf(program)
    const job = this.request(p, p.slot, module, kind, strings)
    if (!job) {
      kernel.releaseFiles(p.slot)
      return -ENOMEM
    }
    this.counters.execs++
    const runs = { path, args: argv.bytes, name }
    if (kernel.hasThreads(p.slot)) {
      kernel.replace(p.slot, job, runs, only)
      return GONE
    }
    if (p.image) this.mappings.isReplaced(p.image)
    kernel.changes.runs(p.slot, runs)
    if (p.image) this.returnMemory(p.image, p)
    kernel.prepareExec(p.slot)
    this.mappings.sweep()
    if (!hasAdapter) this.room.makeWay(p, program)
    this.stopClock(p)
    this.standStill(p)
    if (only === NONE) kernel.dispatchJob(p.slot, job, true)
    else kernel.giveJob(p.slot, only, job)
    if (kernel.queued > 0) this.missed()
    p.moved = true
    this.counters.sent++
    return GONE
  }
  /** The one Worker that can start `program`, which brings no JavaScript along, or `NONE` for any that has its module. */
  private onlyIn(p: Task, program: Program): number {
    // It is compiled here already.
    return keepsFile(program) && !this.mustLeave(p, program) ? this.kernel.worker : NONE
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
  private send(p: Task, program: Program, canComeBack = this.canComeBack(p, program)): boolean {
    if (!canComeBack) return false
    // Afterwards its row may only be written where it is then.
    this.stopClock(p)
    p.moved = this.handOver(
      p,
      program,
      this.mayQueue(p, program, Job.Exec),
      this.startJobOf(program),
      pack(p.argv, p.environ),
    )
    if (p.moved) this.counters.sent++
    return p.moved
  }
  /** Let another Worker go on with a captured process. False when none is idle and it may not `queue`. */
  protected sendCaptured(program: Program, snapshot: Snapshot, queue: boolean): boolean {
    const { proc: p, bytes, ranges, arena, pages } = snapshot
    // Nobody could tell it that there is no room. A shared memory is kept for it.
    if (!program.shared && this.budget.refusal(pages + program.tables)) return false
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
  /** The job says who has kept something back for the program, if anybody has. */
  private startJobOf(program: Program): JobKind {
    if (!this.takesBack(program)) return START
    return { kind: Job.Exec, value: this.kernel.worker + 1, arena: 0, from: 0 }
  }
  /** Gives `p`, for which there is no room here, back to whoever has sent it with this `job`. False when nothing waits for it there. */
  private giveBackJob(p: Task, job: JobRequest): boolean {
    const { kernel } = this
    const sender = job.value - 1
    if (sender === NONE || sender === kernel.worker) return false
    this.stopClock(p)
    this.standStill(p)
    kernel.giveJob(p.slot, sender, { ...job, value: START.value })
    p.moved = true
    this.forgetTask(p)
    this.counters.returned++
    return true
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
    const request = this.request(p, p.slot, program.id, job, payload)
    if (!request) return false
    this.standStill(p)
    const moved = kernel.dispatchJob(p.slot, request, queue)
    if (!moved) kernel.changes.releaseBlocks(request.block, request.bytes)
    if (!moved || kernel.queued > 0) this.missed()
    return moved
  }
  /** Puts what another Worker needs to go on with `p` into the data area, where it belongs to `owner`. */
  private request(
    p: Task,
    owner: number,
    module: number,
    job: JobKind,
    payload: Uint8Array,
  ): JobRequest | undefined {
    const { kernel } = this
    const state = packState(p)
    const bytes = state.length + payload.length
    const block = kernel.changes.reserve(owner, bytes)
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
      let slot = this.kernel.changes.nextJob(mayQueue);
      slot !== NONE;
      slot = this.kernel.changes.nextJob(mayQueue && !this.hasRunning)
    ) {
      const image = this.startJob(slot)
      if (image) return image
      // It could not start. The job had made this Worker busy.
      if (!this.hasRunning) this.kernel.changes.setIdle(true)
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
      kernel.changes.finishJob(slot)
      this.startCommand(task, given)
      return undefined
    }
    if (job.kind === Job.Thread) return this.takeThread(task, job)
    const file = job.module === NONE ? this.finder.openFor(task) : undefined
    if (job.module === NONE && !file) return this.cannotStart(task)
    const program = file ? this.programs.in(file.key) : this.programs.of(job.module)
    const data = unpackState(kernel.data(job.block, job.bytes), task)
    if (job.kind === Job.Exec) {
      const [argv, environ] = unpack(data)
      task.argv = argv
      task.environ = environ
      task.next = program
      // It may have been one of several threads before.
      task.entry = undefined
      if (!file && program.module) return this.launchSent(task, program, job)
      kernel.changes.finishJob(slot)
      if (file) return this.startFile(task, program, file)
      return this.bringFor(task, program, job.kind, (errno) =>
        this.startCompiled(task, program, errno),
      )
    }
    const end = job.from + data.length
    // Below NONE it is on its way to one, with the mappings that it will have there.
    const memory = Math.max(NONE, kernel.memoryOf(slot))
    const pages = memory === NONE ? end / PAGE : kernel.memoryPages(memory)
    const ranges = [{ from: job.from, end }]
    const saved = { proc: task, bytes: data, ranges, pages, arena: job.arena, shared: false }
    task.forkResult = job.value
    if (!hasAllFor(program, job.kind))
      return this.bringToGoOn(program, this.copied(saved), job.kind)
    const at: Waiting = { rounds: undefined }
    const errno = memory === NONE ? this.room.toGoOn(task, program, at, pages) : 0
    if (errno === BLOCK) return this.keep(program, saved, at)
    const image = memory === NONE ? this.room.take(task, program) : this.onMemory(program, memory)
    // It has run before, so it did not fail to start, and an exit would be one that it never made.
    if (!image) return this.cannotStart(task, signaled(Signal.KILL))
    this.occupy(image, task)
    restore(image, saved)
    rewind(image, job.arena, task.entry, this.entrance)
    kernel.changes.finishJob(slot)
    return image
  }
  /** As `launch`, for a program that another Worker has sent with this `job`. */
  private launchSent(p: Task, program: Program, job: JobRequest): Image | undefined {
    this.closeFile(p.slot)
    const at: Waiting = { rounds: undefined }
    const errno = this.room.toGoOn(p, program, at)
    if (errno === BLOCK && this.giveBackJob(p, job)) return undefined
    // The other Worker keeps something back for as long as `p` has this.
    this.kernel.changes.finishJob(p.slot)
    return this.launched(p, program, at, errno)
  }
  private keep(program: Program, saved: Snapshot, at: Waiting): undefined {
    return this.goOnWithRoom(program, this.copied(saved), at)
  }
  /** What came with its job stays only as long as that. */
  private copied(saved: Snapshot): Snapshot {
    const kept = { ...saved, bytes: saved.bytes.slice() }
    this.budget.count(heldBy(kept))
    this.kernel.changes.finishJob(saved.proc.slot)
    return kept
  }

  // What a Worker that has ended told nobody

  /**
   * Another Worker has ended. A program that it had compiled and put into the queue may be known to nobody else, because the browser
   * drops the messages of a Worker that ends. So this one takes those programs too from now on, and gets what is still missing when
   * it does.
   */
  protected inheritQueue(): void {
    const { kernel } = this
    for (let slot = 0; slot < kernel.procHigh; slot++) {
      const module = kernel.proc(slot, P.JobModule)
      const kind = this.queuedKind(slot)
      if (kind !== Job.None && module !== NONE) kernel.addModule(module, kind)
    }
  }
  /** For what the process or thread waits in the queue, or will once the other threads of its last program have left. */
  private queuedKind(slot: number): Job {
    const { kernel } = this
    const state: ProcState = kernel.proc(slot, P.State)
    if (state === ProcState.Ready) return kernel.proc(slot, P.Job)
    return state === ProcState.Running ? kernel.proc(slot, P.After) : Job.None
  }
  /** Gets what is missing of `program` for a job of that `kind`, and then calls `start`, as `compileFor` does. */
  protected abstract bringFor(
    p: Task,
    program: Program,
    kind: Job,
    start: (errno: number) => Image | undefined,
  ): Image | undefined
  /** Whoever goes on with a saved process has nobody to tell why it can't. */
  private bringToGoOn(program: Program, saved: Snapshot, kind: Job): Image | undefined {
    return this.bringFor(saved.proc, program, kind, (errno) => {
      if (errno === 0) this.goOnSaved(program, saved)
      else this.bury(saved, [])
      return undefined
    })
  }
  /** `saved` goes on in an instance of its own as soon as there is room for one. */
  protected abstract goOnSaved(program: Program, saved: Snapshot): void
  /**
   * 0 once `program`, which has a number, is compiled here. `BLOCK` until then, or why it can't be. The system image has the bytes of
   * its own programs. Those of others are only in the file that `p` was started from, which can be another one by now.
   */
  protected findAgain(p: Task, program: Program, request: ExecRequest): number {
    if (program.module) return 0
    // A thread can arrive before the module, even after somebody has replaced the file.
    if (this.image.vouched.hasModule(program.id)) return this.waitFor(p, program)
    const isInImage = program.id < this.image.entries.length
    const start = this.startOf(p, request, [request.executable])
    const errno = isInImage ? 0 : this.finder.find(p, start)
    if (errno !== 0) return errno
    const found = isInImage ? program : start.program!
    const waits = this.prepared(p, start, found)
    if (waits !== 0 || program.module) return waits
    return -(this.failureOf(found) || ENOEXEC)
  }

  /**
   * A program without a number is read from the file that its process holds, unless this Worker has it already. The thread runs
   * in the memory of what the process was started from, so nothing else that is in the file by now will do.
   */
  private takeThread(p: Task, job: JobRequest): Image | undefined {
    const { kernel } = this
    kernel.changes.finishJob(p.slot)
    const start = (program: Program | undefined): Image | undefined => {
      if (program?.failure) this.failureOf(program)
      return this.startThread(p, program, job)
    }
    if (job.module !== FOREIGN) {
      const own = this.programs.of(job.module)
      return own.module ? start(own) : this.bringFor(p, own, job.kind, () => start(own))
    }
    const version = kernel.versionFor(p.slot)
    const file = this.finder.openFor(p, p.home)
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
    abandonCall(this)
    this.options.diagnostic?.(`cannot begin a command: ${String(error)}\n`)
    return -reasonOf(error)
  }
  private cannotStart(p: Task, over = exited(CANNOT_START)): undefined {
    p.over = over
    this.finish(p)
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
    const mayLeave = program.module && program.id !== NONE && !this.room.has(p)
    if (!mayLeave || !this.goesAway(p)) return false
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
    const child = this.childOf(p.preparing!)
    const result = this.prepare(p, p.preparing!)
    if (result === BLOCK) return BLOCK
    if (result !== GONE) {
      this.giveUp(p, p.preparing!)
      return result
    }
    if (child.moved) {
      p.preparing = undefined
      this.forgetTask(child)
      return child.pid
    }
    // It runs at once, on the stack of its parent, which computes nothing meanwhile.
    this.stopClock(p)
    const image = this.started(child)
    // From here on it ends by itself. Until then the end of `p`, when this call breaks down, ends it too.
    p.preparing = undefined
    if (image) this.enter(image)
    this.startClock(p)
    return child.pid
  }
  private beginSpawn(p: Task, request: SpawnRequest): number {
    // Load the program while there is no child to undo.
    const names = candidates(request)
    if (typeof names !== "number" && this.loaded(p, request, names) === BLOCK) return BLOCK
    const unfinished = new Unfinished(p.slot)
    const preparing: Preparing = { request, slot: NONE, pid: NONE, done: 0, unfinished }
    // Before there is a child. A full stack can cut off the call after its change, and then only the end of `p` can find that child.
    p.preparing = preparing
    const slot = this.calls.spawnChild(p, request)
    if (slot < 0) {
      p.preparing = undefined
      // A program that was told to end gets no child, and as on Linux this call never comes back to it.
      return this.calls.gone(p) ? GONE : slot
    }
    preparing.pid = this.kernel.proc(slot, P.Pid)
    preparing.slot = slot
    this.child(p, slot)
    return 0
  }
  /** Do what is left for the child. `GONE` when its program can start, `BLOCK` when `p` has to wait first, or why it cannot. */
  private prepare(p: Task, preparing: Preparing): number {
    this.calls.caller = p
    try {
      return actAll(this.calls, this.childOf(preparing), preparing) || this.startChild(preparing)
    } finally {
      this.calls.caller = undefined
    }
  }
  /** The child looks for the file itself: what was done for it can have changed where that is. */
  private startChild(preparing: Preparing): number {
    const { request } = preparing
    const names = candidates(request)
    return typeof names === "number" ? names : this.exec(this.childOf(preparing), request, names)
  }
  leaveSpawn(p: Task): void {
    if (p.preparing) this.giveUp(p, p.preparing)
  }
  /** The call may have broken down before this Worker knew the child. */
  private childOf({ slot }: Preparing): Task {
    return this.tasks.get(slot) ?? this.adoptTask(slot)
  }
  /** When this breaks down, `p` still knows the child, and its own end tries again. By then the row can be somebody else's. */
  private giveUp(p: Task, preparing: Preparing): void {
    const { kernel, tasks } = this
    if (preparing.slot === NONE) findCutOff(kernel, p, preparing, (slot) => tasks.has(slot))
    const { slot, pid } = preparing
    if (slot !== NONE && kernel.find(pid) === slot) this.endUnstarted(this.childOf(preparing))
    p.preparing = undefined
  }
  /** The end of a child that has run nothing. One that another Worker has already goes on there. */
  private endUnstarted(child: Task): void {
    const { kernel } = this
    if (kernel.proc(child.slot, P.Worker) !== kernel.worker) return this.forgetTask(child)
    child.over = exited(CANNOT_START + 1)
    kernel.changes.forgetChild(child.slot)
    if (child.image) this.vacate(child.image)
    else this.finish(child)
  }
  /**
   * The instance in which the program of `child` can run at once. Without one `child` has ended, or it waits for memory and goes on
   * by itself.
   */
  protected abstract started(child: Task): Image | undefined
  /** Bring and compile the program that `request` means, unless it is one that the Worker of the lanes compiles. `BLOCK` while that is under way. `exec` finds out again why there is none. */
  private loaded(p: Task, request: SpawnRequest, names: readonly string[]): number {
    const start = this.startOf(p, request, names)
    const errno = this.finder.find(p, start)
    const isReady = errno !== 0 || start.hasAdapter
    const waits = isReady ? errno : this.prepared(p, start, start.program!)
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
