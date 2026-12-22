/**
 * What every Worker does with programs: compile and start them, lend an instance to a forked child, and
 * give it back. How a program waits is the business of `suspend-host.ts` and `park-host.ts`.
 */
import { BLOCK, type ExecRequest, GONE, type SpawnRequest, type StringBlock } from "../abi/calls.ts"
import { candidates, interpreterArguments, interpreterOf } from "../abi/exec-request.ts"
import { clearSeat, type Entrance, type Placement } from "../abi/placement.ts"
import { LEAVE } from "../abi/trap.ts"
import { EACCES, EAGAIN, ELOOP, ENOEXEC, FT_FILE, SignalMode } from "../abi/wire.ts"
import { FileType, newStat, ROOT_INO } from "../files/src/store.ts"
import { CombinedCalls, type Lifecycle } from "./calls.ts"
import type { Caller, FiveCalls } from "./core/five.ts"
import { versionOf } from "./core/version.ts"
import type { Files } from "./files.ts"
import { type JobRequest, Kernel, MaskChange } from "./kernel/kernel.ts"
import { exited, F, FD_PREOPEN, FileKind, Job, MAX_FDS, MAX_SIGNAL, NONE, P, Signal, signaled, wasSignaled } from "./kernel/layout.ts"
import {
  adopt, type Compiled, engine, forget, type Image, instantiate, isCaptured, makeForkable, makePlace, makeRoom, PAGE, Program, restore, rewind, save, type Snapshot,
} from "./program.ts"
import { type SlotLimits, Slots } from "./slots.ts"
import type { Question } from "../late/questions.ts"
import type { SystemImage } from "./system-image.ts"
import { type Preparing, Task } from "./task.ts"

const EXEC_BITS = 0o111
const FAULT_STATUS = 1
const CANNOT_START = 126
const SCRIPT_LINE = 256
/** How often one script may name another as its interpreter, as on Linux. */
const MAX_SCRIPTS = 5
/** How often and how long to wait for other Workers to give up memories when the engine has no room. */
const ROOM_TRIES = 8
const ROOM_WAIT_MS = 25
const encoder = new TextEncoder()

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
  /** Compare every kept instance with one that never ran. For tests. */
  readonly checked?: boolean
  /** Which version of the calls in `core/`. */
  readonly five?: string
  /** Tell the page what a process waits for. */
  readonly want?: (question: Question) => void
  readonly trace?: (line: string) => void
  readonly diagnostic?: (text: string) => void
  /** Tell the other Workers about a program that this one compiled. */
  readonly share?: (compiled: Compiled) => void
  /** Ask for a call after a turn of the event loop. Bun handles many port messages in one turn, so it needs another way. */
  readonly askTurn?: (turn: () => void) => void
  /** Make a program ready to run. `checked` adds what the comparison of kept instances needs. */
  readonly compile: (id: number, source: Uint8Array<ArrayBuffer>, checked: boolean | undefined) => Promise<Compiled>
  /** Make the module that its forked processes go on in. Asked for when it first forks. */
  readonly companion: (source: Uint8Array<ArrayBuffer>, module: WebAssembly.Module) => Promise<WebAssembly.Module>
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
}

export function block(strings: readonly string[]): StringBlock {
  let text = ""
  for (const string of strings) text += `${string}\0`
  return { bytes: encoder.encode(text), count: strings.length }
}
export function environment(env: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(env).map(([name, value]) => `${name}=${value}`)
}

export abstract class Host implements Lifecycle {
  readonly counters: Counters = { forks: 0, splits: 0, execs: 0, suspends: 0, turns: 0, sent: 0, moved: 0, taken: 0, takenMs: 0, takenMostMs: 0, starved: 0 }
  readonly calls: CombinedCalls
  private readonly five: (caller: Caller) => FiveCalls
  readonly slots: Slots
  readonly meteredCalls: number
  protected readonly tasks = new Map<number, Task>()
  protected readonly programs = new Map<string, Program>()
  protected readonly spread: Spread
  private readonly stat = newStat()
  protected abstract readonly placement: Placement<Task>
  protected abstract readonly entrance: Entrance | undefined

  constructor(readonly kernel: Kernel, readonly files: Files, readonly image: SystemImage, protected readonly options: HostOptions) {
    this.meteredCalls = options.meteredCalls ?? 256
    this.spread = options.spread ?? Spread.BUSY
    this.slots = new Slots(options.kept, options.checked ? (program) => this.untouched(program) : undefined)
    kernel.onStarving = () => this.slots.makeRoom()
    files.questions.tell = options.want
    engine.doing = (what) => kernel.doing(what)
    const calls = new CombinedCalls(kernel, files, image, this)
    this.calls = options.trace ? traced(calls, kernel.worker, options.trace) : calls
    this.five = versionOf(options.five).start(this.calls)
    this.calls.proc.pagesOf = (slot) => (this.tasks.get(slot)?.image?.exports.memory.buffer.byteLength ?? 0) / PAGE
  }

  abstract tick(p: Task): number
  /** Run `image` until it ends, forks, execs or waits, and whatever comes after it. */
  protected abstract enter(image: Image): void
  /** Whether another program than `p` computes here and wants to go on. */
  protected abstract isCrowded(p: Task): boolean
  /** No Worker was free for a process that was to go to another one. */
  protected abstract missed(): void

  // Programs

  /** Another Worker compiled a program. */
  learn(compiled: Compiled): void {
    const program = this.programOf(compiled.id, 0)
    if (!program.module) this.ready(program, compiled)
    else if (compiled.companion) this.canFork(program, compiled.companion)
  }
  private programOf(id: number, version: number, name = ""): Program {
    const key = version ? `${name}:${version}` : String(id)
    let program = this.programs.get(key)
    if (!program) this.programs.set(key, (program = new Program(name || key, id)))
    return program
  }
  private ready(program: Program, compiled: Compiled): void {
    adopt(program, compiled)
    if (program.id !== NONE) this.kernel.addModule(program.id, Job.Exec)
    if (compiled.companion) this.canFork(program, compiled.companion)
    this.wakeWaiting(program)
  }
  private wakeWaiting(program: Program): void {
    for (const slot of program.waiting.splice(0)) this.kernel.wakeProcess(slot)
  }
  /** The program in the file that `this.stat` describes. */
  private find(): Program {
    const { ino, aux, mtime } = this.stat
    return aux > 0 ? this.programOf(aux - 1, 0) : this.programOf(NONE, mtime, String(ino))
  }
  /** A program of the system image, compiled. */
  protected async programAt(path: string): Promise<Program> {
    this.files.actFor(0, 0)
    const errno = this.files.stat(ROOT_INO, path, true, this.stat)
    if (errno < 0 || this.stat.aux === 0) throw new Error(`no program ${path}: ${errno}`)
    const { name } = this.image.entries[this.stat.aux - 1]!
    await this.preload(name)
    return this.find()
  }
  /** The same by its name in the image. */
  async programFor(name: string): Promise<Program> {
    await this.preload(name)
    return this.programOf(this.image.entries.findIndex((entry) => entry.name === name), 0)
  }
  /** Compile without waiting for it. The program's `waiting` processes are woken when it is done. */
  protected load(program: Program, bytes: Uint8Array): void {
    if (program.loading) return
    program.loading = true
    const source = bytes.slice()
    this.options.compile(program.id, source, this.options.checked).then((compiled) => this.compiled(program, compiled, source)).catch((error: unknown) => {
      this.options.diagnostic?.(`cannot compile ${program.name}: ${String(error)}\n`)
      program.failed = true
      this.wakeWaiting(program)
    })
  }
  protected compiled(program: Program, compiled: Compiled, source: Uint8Array<ArrayBuffer>): void {
    if (program.module) return
    this.ready(program, compiled)
    if (program.id !== NONE) this.options.share?.(compiled)
    else if (compiled.fork) program.source = source
  }
  /** Compile a program of the system image before anybody asks for it. */
  preload(name: string): Promise<void> {
    const id = this.image.entries.findIndex((entry) => entry.name === name)
    const program = this.programOf(id, 0)
    if (program.module) return Promise.resolve()
    this.load(program, this.image.bytesOf(id))
    return new Promise((resolve) => {
      const look = (): void => void (program.module || program.failed ? resolve() : setTimeout(look, 1))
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
    return instantiate(program, makePlace(program, this.calls, this.five, this.placement), this.entrance)
  }
  /** Bind an image to a process and make its signal handlers callable. */
  protected occupy(image: Image, p: Task): void {
    const { seat } = image.place
    seat.proc = p
    p.image = image
    if (seat.dispatch) return
    const dispatch = image.exports.__waffle_signal_dispatch
    if (dispatch) seat.dispatch = this.dispatcher(image, dispatch)
  }
  protected abstract dispatcher(image: Image, dispatch: () => number): () => number | Promise<number>

  private made(program: Program): Image {
    this.slots.counts.made++
    const image = this.make(program)
    const { first } = program
    // It has not run yet, so its memory is what every later run must find.
    if (first.bytes.length < first.length) program.first = { ...first, bytes: image.place.guest.bytes.slice(first.from, first.from + first.length) }
    return image
  }
  /** An instance for `program` with room for `pages`, or undefined when the engine has none. */
  protected instance(program: Program, pages = 0): Image | undefined {
    for (let tries = 0; ; tries++) {
      try {
        const image = this.slots.take(program) ?? this.made(program)
        makeRoom(image, pages)
        return image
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
  protected launch(p: Task): Image | undefined {
    const program = p.next!
    p.next = undefined
    const image = this.instance(program)
    if (!image) {
      p.over = signaled(Signal.KILL)
      this.finish(p)
      return undefined
    }
    this.occupy(image, p)
    if (program.asksInherited) p.inherited = this.openIn(p.slot)
    return image
  }
  private openIn(slot: number): number[] {
    const words = Array.from({ length: MAX_FDS }, (_, fd) => this.kernel.fdWord(slot, fd))
    return words.flatMap((word, fd) => (word && !(word & FD_PREOPEN) ? [fd] : []))
  }

  // What a program did when it left its instance

  /** The status it ended with, when it did. `error` is what it threw, or undefined when it returned. */
  protected outcome(image: Image, error: unknown): void {
    const p = image.place.seat.proc
    // A stack that ran out may have left a call in the middle.
    this.files.waiter = -1
    if (error !== undefined && error !== LEAVE) image.spoiled = true
    if (p.over !== undefined || p.next || p.moved) return
    const signal = this.kernel.proc(p.slot, P.Kill)
    if (signal !== 0) p.over = signaled(signal)
    else if (error === undefined) p.over = exited(0)
    else p.over = this.fault(p, error)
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
    p.image = undefined
    const lender = this.nextLender(image.lenders)
    if (p.over !== undefined && wasSignaled(p.over)) image.spoiled = true
    if (!lender) this.slots.give(image)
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
      this.bury(lender)
    }
  }
  /** Take away the processes that do not have to wait until the one in `image` has left it. `vfork` parents do. */
  protected free({ lenders }: Image): Snapshot[] {
    return lenders.splice(0, lenders.findLastIndex(({ shared }) => !shared) + 1)
  }
  /** It was killed while its child had its instance. */
  protected bury(lender: Snapshot): void {
    forget(lender)
    lender.proc.over ??= signaled(this.kernel.proc(lender.proc.slot, P.Kill) || Signal.KILL)
    this.finish(lender.proc)
  }
  // Fork

  forkReserve(p: Task): number {
    if (this.kernel.isFull) return -EAGAIN
    const image = p.image!
    const { program } = image
    const waits = program.companion || program.companionFailed ? 0 : this.awaitCompanion(p, program)
    if (waits !== 0) return waits
    if (!program.companion) {
      // The next fork tries again.
      program.companionFailed = false
      return -EAGAIN
    }
    makeForkable(image)
    return 0
  }
  /** `BLOCK` while the program's companion is made, for a host whose programs can suspend. */
  protected abstract awaitCompanion(p: Task, program: Program): number
  protected loadCompanion(program: Program): void {
    if (program.makingCompanion) return
    program.makingCompanion = true
    this.options.companion(this.sourceOf(program), program.module!).then(
      (companion) => this.madeCompanion(program, companion),
      (error: unknown) => this.noCompanion(program, error),
    ).finally(() => {
      program.makingCompanion = false
      this.wakeWaiting(program)
    })
  }
  protected sourceOf({ id, source }: Program): Uint8Array<ArrayBuffer> {
    return source ?? this.image.bytesOf(id).slice()
  }
  protected madeCompanion(program: Program, companion: WebAssembly.Module): void {
    if (program.companion) return
    this.canFork(program, companion)
    const { id, module, first, again, fork } = program
    if (id !== NONE) this.options.share?.({ id, module: module!, first, again, fork, companion })
  }
  protected noCompanion(program: Program, error: unknown): void {
    this.options.diagnostic?.(`${program.name} cannot fork: ${String(error)}\n`)
    program.companionFailed = !program.companion
  }
  private canFork(program: Program, companion: WebAssembly.Module): void {
    program.companion = companion
    program.source = undefined
    if (program.id !== NONE) this.kernel.addModule(program.id, Job.Resume)
  }
  /**
   * The program unwound for `fork`. The child goes on in this instance, and the parent waits for it. In a crowded Worker
   * the child leaves instead, and the parent goes on.
   */
  protected lend(image: Image): void {
    this.counters.forks++
    const parent = image.place.seat.proc
    const slot = this.kernel.fork(parent.slot)
    const saved = save(image, parent, parent.borrowed)
    parent.borrowed = false
    if (slot < 0) {
      parent.forkResult = slot
      rewind(image, saved.arena)
      forget(saved)
      return
    }
    const { program } = image
    const child = this.child(parent, slot)
    parent.forkResult = child.pid
    if (!saved.shared && this.mayQueue(parent, program, Job.Resume) && this.sendCaptured(program, { ...saved, proc: child }, true)) return rewind(image, saved.arena)
    parent.image = undefined
    image.lenders.push(saved)
    this.occupy(image, child)
    rewind(image, saved.arena)
  }
  private child(parent: Task, slot: number): Task {
    const child = this.adoptTask(slot)
    child.argv = parent.argv
    child.environ = parent.environ
    for (const [which, limit] of parent.limits) child.limits.set(which, limit)
    return child
  }
  protected adoptTask(slot: number): Task {
    const task = new Task(slot, this.kernel.proc(slot, P.Pid))
    this.tasks.set(slot, task)
    this.files.greet(slot)
    this.kernel.setLoad(this.tasks.size)
    return task
  }
  /** An instance for a program that forked, which had `pages`. */
  protected second(program: Program, pages: number): Image | undefined {
    const image = this.instance(program, pages)
    if (image) makeForkable(image)
    return image
  }
  /** Put a saved process back into an instance. */
  protected resume(image: Image, snapshot: Snapshot): Image {
    this.occupy(image, snapshot.proc)
    restore(image, snapshot)
    forget(snapshot)
    return image
  }

  // Exec

  exec(p: Task, request: ExecRequest, scripts = 0, name = request.executable): number {
    const { stat } = this
    const errno = this.lookUp(p, request.executable)
    if (errno < 0) return errno
    if (stat.type !== FileType.FILE || !(stat.mode & EXEC_BITS)) return -EACCES
    const comes = this.whole(p)
    if (comes < 0) return comes
    const image = stat.aux > 0 ? this.image.bytesOf(stat.aux - 1) : undefined
    const head = image ?? this.contents(p, request.executable, SCRIPT_LINE)
    if (typeof head === "number") return head
    if (!isWasm(head)) return this.script(p, head, request, scripts, name)
    const program = this.find()
    if (!program.module && !this.startsElsewhere(program)) {
      if (program.failed) return -ENOEXEC
      const whole = image ?? this.contents(p, request.executable, stat.size)
      if (typeof whole === "number") return whole
      const waits = this.await(this.calls.caller ?? p, program, () => whole)
      if (waits !== 0) return waits
    }
    this.counters.execs++
    p.argv = request.argv
    p.environ = request.environ
    this.kernel.prepareExec(p.slot)
    this.kernel.commands.runs(p.slot, this.absolute(p, request.executable), request.argv.bytes, name)
    const away = !program.module || (program.id !== NONE && this.goesAway(p))
    if (away && this.send(p, program, !program.module)) return GONE
    p.next = program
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
    if (stat.type !== FileType.FILE || stat.aux >= 0) return 0
    calls.mayWait(p)
    return files.waited(calls.askContents(stat.ino))
  }
  private dirOf(p: Task, path: string): number {
    this.calls.actFor(p.slot)
    if (path.charCodeAt(0) === 47) return ROOT_INO
    return this.files.inoOf(this.kernel.fileWord(this.kernel.proc(p.slot, P.Cwd) - 1, F.Object))
  }
  private contents(p: Task, path: string, length: number): Uint8Array | number {
    const handle = this.files.open(this.dirOf(p, path), path, 1024, 0)
    if (handle < 0) return handle
    const bytes = new Uint8Array(length)
    const n = this.files.read(handle, bytes, 0)
    this.files.close(handle)
    return n < 0 ? n : bytes.subarray(0, n)
  }
  private script(p: Task, head: Uint8Array, { executable, argv, environ }: ExecRequest, scripts: number, name: string): number {
    const names = interpreterOf(head.subarray(0, SCRIPT_LINE))
    if (!names) return -ENOEXEC
    if (scripts === MAX_SCRIPTS) return -ELOOP
    return this.exec(p, { executable: names[0]!, argv: interpreterArguments(names.concat(executable), argv), environ }, scripts + 1, name)
  }
  /** Whether a program that is about to start should do so in another Worker. */
  private goesAway(p: Task): boolean {
    if (this.spread === Spread.NONE) return false
    return this.isCrowded(p) || (this.spread !== Spread.CROWDED && this.kernel.isBackground(p.slot)) || (this.spread === Spread.STAGES && this.isStage(p))
  }
  /** Whether a process that is about to start or was just forked should wait for another Worker instead of sharing this one. */
  private mayQueue(p: Task, program: Program, kind: Job): boolean {
    return this.spread !== Spread.NONE && this.isCrowded(p) && this.kernel.isWorthLeaving(program.id, kind)
  }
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
  /** Let another Worker start the program of `p`. False when it stays here, which it may not if it `must` go. */
  protected send(p: Task, program: Program, must = false): boolean {
    p.moved = this.handOver(p, program, must || this.mayQueue(p, program, Job.Exec), { kind: Job.Exec, value: 0, arena: 0, from: 0 }, pack(p.argv, p.environ))
    if (p.moved) this.counters.sent++
    return p.moved
  }
  /** Let another Worker go on with a captured process. False when none is idle and it may not `queue`. */
  protected sendCaptured(program: Program, snapshot: Snapshot, queue: boolean): boolean {
    const { proc: p, bytes, ranges, arena } = snapshot
    const { from, end } = ranges[0]!
    if (!this.handOver(p, program, queue, { kind: Job.Resume, value: p.forkResult, arena, from }, bytes.subarray(0, end - from))) return false
    this.counters.moved++
    this.forgetTask(p)
    forget(snapshot)
    return true
  }
  private handOver(p: Task, { id: module }: Program, queue: boolean, job: Pick<JobRequest, "kind" | "value" | "arena" | "from">, payload: Uint8Array): boolean {
    const { kernel } = this
    // Only this Worker has a program from a file.
    if (module === NONE) return false
    if (!queue && !kernel.hasIdleWorker(module, job.kind)) {
      this.missed()
      return false
    }
    const state = packState(p)
    const bytes = state.length + payload.length
    const block = kernel.reserve(p.slot, bytes)
    if (block === NONE) return false
    const data = kernel.data(block, bytes)
    data.set(state)
    data.set(payload, state.length)
    const moved = kernel.dispatchJob(p.slot, { ...job, module, block, bytes }, queue)
    if (!moved) kernel.releaseBlocks(block, bytes)
    if (!moved || kernel.queued > 0) this.missed()
    return moved
  }
  /** Take the next process that was sent here, or one from the queue. Answers its instance, ready to run. */
  protected takeJob(mayQueue = true): Image | undefined {
    for (let slot = this.kernel.nextJob(mayQueue); slot !== NONE; slot = this.kernel.nextJob(mayQueue)) {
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
    if (job.kind === Job.None) throw new Error(`process ${slot} has no job, so another Worker acts under number ${kernel.worker}`)
    const { counters } = this
    const waited = kernel.queueTime(slot)
    counters.taken++
    counters.takenMs += waited
    counters.takenMostMs = Math.max(counters.takenMostMs, waited)
    const task = this.adoptTask(slot)
    const program = this.programs.get(String(job.module))!
    const data = unpackState(kernel.data(job.block, job.bytes), task)
    if (job.kind === Job.Exec) {
      const [argv, environ] = unpack(data)
      kernel.finishJob(slot)
      task.argv = argv
      task.environ = environ
      task.next = program
      return this.launch(task)
    }
    const end = job.from + data.length
    const pages = end / PAGE
    const image = this.second(program, pages)
    if (!image) {
      task.over = exited(CANNOT_START)
      this.finish(task)
      return undefined
    }
    task.forkResult = job.value
    this.occupy(image, task)
    restore(image, { proc: task, bytes: data, ranges: [{ from: job.from, end }], pages, arena: job.arena, shared: false })
    kernel.finishJob(slot)
    return image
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
      if (request.signalDefault & (1n << BigInt(signal - 1))) calls.signal(child, signal, SignalMode.DEFAULT)
    if (request.signalMask !== undefined) calls.setSignalMask(child, MaskChange.Set, request.signalMask)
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
      if (this.stat.type === FileType.FILE && this.stat.mode & EXEC_BITS) break
    }
    return found
  }
  /** `BLOCK` while the program in `path`, or the interpreter that it names, is brought and compiled. Zero also when `exec` will fail. */
  private loaded(p: Task, path: string, scripts = 0): number {
    const { stat } = this
    const errno = this.lookUp(p, path) || this.whole(p)
    if (errno === BLOCK) return BLOCK
    if (errno < 0 || stat.type !== FileType.FILE) return 0
    const { aux, size } = stat
    const head = aux > 0 ? this.image.bytesOf(aux - 1) : this.contents(p, path, SCRIPT_LINE)
    if (typeof head === "number") return 0
    if (!isWasm(head)) {
      const names = scripts === MAX_SCRIPTS ? undefined : interpreterOf(head.subarray(0, SCRIPT_LINE))
      return names ? this.loaded(p, names[0]!, scripts + 1) : 0
    }
    const program = this.find()
    if (program.module || program.failed) return 0
    const whole = aux > 0 ? head : this.contents(p, path, size)
    return typeof whole === "number" ? 0 : this.await(p, program, () => whole)
  }

  /** Whether an image stands captured in a fork. */
  protected captured(image: Image): boolean {
    return image.place.seat.proc.over === undefined && isCaptured(image)
  }

  /** One line per process and per Worker, for a hang report. */
  describe(): string {
    const local = Array.from(this.tasks.values(), (p) => `${p.slot}: image=${p.image ? p.image.program.name : "-"} waits=${p.resume !== undefined} seen=${p.seen} over=${p.over}`)
    return [`Worker ${this.kernel.worker}`].concat(this.kernel.describe(), local).join("\n")
  }
}

/** What a process has in its Worker beside its memory: its alarm, its limits, and before them how many bytes that is. */
function packState({ alarm, alarmEvery, limits }: Task): Uint8Array {
  const rows = Array.from(limits, ([which, [soft, hard]]) => [which, soft, hard]).flat()
  const numbers = new Float64Array([0, alarm + performance.timeOrigin, alarmEvery].concat(rows))
  numbers[0] = numbers.byteLength
  return new Uint8Array(numbers.buffer)
}
/** Gives it to the process here, and answers the bytes after it. */
function unpackState(data: Uint8Array, p: Task): Uint8Array {
  const length = new Float64Array(data.slice(0, Float64Array.BYTES_PER_ELEMENT).buffer)[0]!
  const [, alarm, every, ...rows] = new Float64Array(data.slice(0, length).buffer) as unknown as [number, number, number, ...number[]]
  p.alarm = alarm - performance.timeOrigin
  p.alarmEvery = every
  for (let at = 0; at < rows.length; at += 3) p.limits.set(rows[at]!, [rows[at + 1]!, rows[at + 2]!])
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
function unpack(data: Uint8Array): [StringBlock, StringBlock] {
  const bytes = data.slice()
  const [argc, argBytes, envc, envBytes] = new Int32Array(bytes.buffer, 0, 4) as unknown as [number, number, number, number]
  const from = 4 * Int32Array.BYTES_PER_ELEMENT
  return [{ count: argc, bytes: bytes.subarray(from, from + argBytes) }, { count: envc, bytes: bytes.subarray(from + argBytes, from + argBytes + envBytes) }]
}
function isWasm(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && bytes[0] === 0 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d
}

function brief(value: unknown): string {
  if (value instanceof Uint8Array) return `${value.length}b`
  return typeof value === "object" ? "{}" : String(value)
}

const QUIET = new Set(["gone", "deliverable", "spent"])
function traced(calls: CombinedCalls, worker: number, trace: (line: string) => void): CombinedCalls {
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
