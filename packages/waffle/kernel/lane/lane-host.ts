/**
 * The kernel's end of all lanes. It is a host like the others and has the tables, but its programs run in Workers that
 * have only a lane. The imports are the same functions that other programs call: here the window is the memory they see.
 */
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { BLOCK, GONE, type StringBlock } from "../abi/calls.ts"
import { LEAVE } from "../abi/trap.ts"
import { EAGAIN, ENOEXEC } from "../abi/wire.ts"
import {
  type BlockingImport,
  ENDLESS,
  clearSeat,
  type Placement,
  promisedWaits,
  type Seat,
  type SeldomWaits,
} from "../abi/placement.ts"
import {
  type Files,
  type Kernel,
  Doing,
  exited,
  type Limits,
  hasBegun,
  isBeginning,
  NONE,
  notStarted,
  P,
  Signal,
  signaled,
  type Task,
  sleep,
} from "../core.ts"
import { unpack, unpackState } from "../worker/hand-over.ts"
import { Host } from "../worker/host.ts"
import type { HostOptions } from "../worker/options.ts"
import { makePlace, type Program } from "../worker/program.ts"
import type { ProgramFile } from "../worker/program-file.ts"
import { NO_ADAPTER } from "../late/adapted.ts"
import type { SystemImage } from "../late/system-image.ts"
import { Turns } from "../worker/turns.ts"
import type { NumberedAdapter } from "./adapters.ts"
import {
  Bell,
  Flag,
  Handled,
  L,
  type LaneBuffers,
  makeLane,
  REASON_BYTES,
  Reply,
  Special,
  Turn,
  WINDOW_START,
  WORDS_PER_ARGUMENT,
} from "./layout.ts"
import type { RefusedStart, RunnerInit, Starting } from "./messages.ts"
import { ALWAYS, type Shape, SHAPES } from "./shapes.ts"

/** Longest sleep while a program is being compiled here. */
const LOADING_NAP_MS = 1
/** How often messages get a turn while there is always something to do. */
const TURN_MS = 5
/**
 * What the page sends can arrive after the wake that announces it, and a sleep would keep it out. So the first sleep after a wake
 * is short, and each further one is twice as long as the last.
 */
const FIRST_NAP_MS = 10
const LONGEST_NAP_MS = 1000
const SPINS = 2000
const CANNOT_START = 126
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/** To the Worker of a program, once. */
export interface RunnerStart {
  /** The path that it was started by, for reports. */
  readonly name: string
  readonly module: WebAssembly.Module
  /** The memory that it wants from outside. */
  readonly outside: Limits | undefined
  readonly adapter: NumberedAdapter
  readonly argv: StringBlock
  readonly environ: StringBlock
}
export interface LaneOptions extends HostOptions {
  /** The page is to start a Worker for a program that comes later. */
  readonly onWanted: (runner: number, init: RunnerInit) => void
  /** The page is to give this program a port. It waits for that, but whoever ends it does not. */
  readonly onStarting: (starting: Starting) => void
  /** This runner is used up, and its Worker may be ended at once: it never had anything of others. */
  readonly onSpent: (runner: number) => void
  readonly onRefused: (refused: RefusedStart) => void
  /** How many Workers wait for a program. */
  readonly spare: number
  /** How long to look for the next call before going to sleep, in tries. */
  readonly spins?: number
}
type Answer = number | Promise<number>
type LaneImport = (...args: readonly (number | bigint)[]) => Answer
/** What a call answers that has to wait. Nobody sees it: its answer is in `LaneHost.late`. */
const WAITS = 0
interface Served {
  readonly name: string
  readonly call: LaneImport
  readonly shape: Shape
}

class Runner {
  readonly words: Int32Array
  readonly wide: BigInt64Array
  /** A call is being answered, so it is not the program's turn whatever the lane says. */
  busy = false
  /** It has said whether it can run its program, so the message that starts it has arrived. */
  began = false
  /** Its wait is over, and its call has neither been answered nor begun to wait again. */
  moving = false
  /** Who waits for the program's signal handlers, the innermost last. */
  readonly handling: ((flags: number) => void)[] = []
  task: Task | undefined
  /** The number of the one that its program has. */
  adapter = NO_ADAPTER
  seat: Seat<Task> | undefined
  /** The wake word of its process, as the program last heard of it. */
  heard = 0
  served: readonly (Served | undefined)[] = []
  constructor(
    readonly number: number,
    readonly lane: LaneBuffers,
    private readonly port: MessagePort,
  ) {
    this.words = new Int32Array(lane.control)
    this.wide = new BigInt64Array(lane.control)
  }
  /** Its message is on the way, for which this Worker has to take turns of its event loop. */
  get isStarting(): boolean {
    return this.task !== undefined && !this.began
  }
  /** When the program that computes has to hear its alarm. During a call `until` of its task says that. */
  get alarm(): number {
    return this.busy || !this.task ? Infinity : this.task.alarm
  }
  start(start: RunnerStart): void {
    this.port.postMessage(start)
  }
  get asks(): boolean {
    return !this.busy && this.task !== undefined && Atomics.load(this.words, L.Turn) === Turn.Kernel
  }
}
interface Waiter {
  readonly p: Task
  readonly go: () => void
}
/** A process with a program that is compiled. It waits for a runner. */
interface Ready {
  readonly p: Task
  readonly program: Program
  readonly adapter: number
}

export class LaneHost extends Host {
  protected readonly placement: Placement<Task>
  protected readonly entrance = undefined
  private readonly bell: Int32Array
  private readonly runners: Runner[] = []
  private nextRunner = 0
  private readonly unplaced: Ready[] = []
  /** So many processes wait for their programs. */
  private preparing = 0
  /** By number. */
  private readonly adapters = new Map<number, NumberedAdapter>()
  private readonly waiting = new Map<number, Waiter>()
  private turned = (): void => {}
  private readonly turns = new Turns(() => this.turned())
  private turnAt = 0
  private seenWake: number
  private napMs = FIRST_NAP_MS
  /**
   * This Worker itself gave one of its processes a signal or a program. Only others change its wake word. True at first,
   * because it may have been given a program before it was there to see that word change.
   */
  private isOwnWake = true
  private readonly spins: number
  /**
   * The answer of the call that was just made, when it has to wait. Between the lane and a call there may be a function in
   * Wasm, as in front of those with many arguments, and that would make a number of the promise.
   */
  private late: Promise<number> | undefined

  constructor(
    kernel: Kernel,
    files: Files,
    image: SystemImage,
    private readonly own: LaneOptions,
  ) {
    super(kernel, files, image, own)
    this.bell = kernel.bell!.words
    this.spins = own.spins ?? SPINS
    this.seenWake = kernel.workerWake
    const { whole, again } = promisedWaits<Task>(this.calls, (p) => this.wait(p))
    /** Answers `BLOCK` when the wait is over. Then `serve` makes the whole call again. */
    const patient =
      (seat: Seat<Task>, call: LaneImport, seldom: SeldomWaits): LaneImport =>
      (...args) => {
        const first = call(...args)
        return first === BLOCK ? again(seat, seldom) : first
      }
    const noting =
      (call: LaneImport): LaneImport =>
      (...args) => {
        const answer = call(...args)
        if (typeof answer === "number") return answer
        this.late = answer
        return WAITS
      }
    this.placement = {
      plain: (seat, call, signature, seldom) =>
        adapted(
          signature,
          seldom ? noting(patient(seat, call as LaneImport, seldom)) : (call as LaneImport),
        ) as WebAssembly.ImportValue,
      blocking: (seat: Seat<Task>, spec: BlockingImport) =>
        adapted(
          spec.signature ?? "",
          noting(((a: number, b: number, c: number, d: number, e: number) =>
            whole(seat, spec, a, b, c, d, e)) as LaneImport),
        ) as WebAssembly.ImportValue,
      // Its program has a Worker of its own, so nobody else waits for it.
      charge() {},
      budget: new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS),
      pause: () => {
        throw new Error("the Worker of a program does this")
      },
    }
    kernel.onWake = (slot) => {
      if (this.waiting.has(slot)) this.woken(slot)
      else this.isOwnWake = true
    }
  }
  /**
   * Has Workers ready for the next programs. The channel to each is made here, and this end never moves: Firefox loses
   * messages of a port that came from elsewhere, when the object it had there is cleaned up.
   */
  private keepSpare(): void {
    const { spins, spare, onWanted } = this.own
    for (
      let missing = spare - this.runners.filter(({ task }) => !task).length;
      missing > 0;
      missing--
    ) {
      const { port1, port2 } = new MessageChannelConstructor()
      const lane = makeLane(this.bell.buffer as SharedArrayBuffer)
      const number = this.nextRunner++
      this.runners.push(new Runner(number, lane, port1))
      onWanted(number, { lane, port: port2, spins })
    }
  }

  /** The page tells of each before a file has it. The message may come after the first process that needs it. */
  hearOf(adapter: NumberedAdapter): void {
    this.adapters.set(adapter.number, adapter)
  }

  /** The page has no Worker for this one. When there is no other, whoever waits for one ends, and the next program makes the page try again. */
  lose(number: number): void {
    const lost = this.runners.find((runner) => runner.number === number)
    if (!lost || lost.began) return
    this.runners.splice(this.runners.indexOf(lost), 1)
    this.own.onSpent(number)
    const hasOther = this.runners.some(({ task }) => !task)
    const others = hasOther ? [] : this.unplaced.splice(0).map(({ p }) => p)
    for (const p of (lost.task ? [lost.task] : []).concat(others)) this.failStart(p, EAGAIN)
  }
  /** Its program gets no answer any more, and nobody would hear that it is over. */
  kill(number: number): void {
    const task = this.runners.find((runner) => runner.number === number)?.task
    if (task) this.kernel.kill(task.pid, Signal.KILL)
  }
  /** `p` is over, and no code of its program has run. `errno` is for whoever asks why, unless somebody has ended it. */
  private failStart(p: Task, errno: number): void {
    if (!this.calls.gone(p)) p.over = this.notBegun(p, errno)
    this.conclude(p, LEAVE)
    this.finish(p)
  }
  private notBegun({ slot }: Task, errno: number): number {
    return isBeginning(this.kernel, slot) ? notStarted(errno) : exited(CANNOT_START)
  }

  // The loop

  async open(): Promise<never> {
    this.keepSpare()
    for (;;) {
      const rings = Atomics.load(this.bell, Bell.Rings)
      if (await this.work()) {
        if (performance.now() - this.turnAt > TURN_MS) await this.turn()
        continue
      }
      if (this.isRung(rings)) continue
      await this.turn()
      // What that turn brought, such as a program from the page, has rung no bell.
      if (await this.work()) continue
      if (Atomics.load(this.bell, Bell.Rings) === rings) this.sleep(rings)
    }
  }
  private async work(): Promise<boolean> {
    let found = false
    for (const runner of Array.from(this.runners)) {
      if (!runner.asks) continue
      found = true
      this.answer(runner)
    }
    if (this.isOwnWake || this.kernel.workerWake !== this.seenWake) {
      this.isOwnWake = false
      this.napMs = FIRST_NAP_MS
      this.seenWake = this.kernel.workerWake
      found = this.look() || found
    }
    const now = performance.now()
    for (const { p } of Array.from(this.waiting.values())) if (p.until <= now) this.woken(p.slot)
    // One that computes makes no call in which it would hear its alarm.
    for (const runner of this.runners) if (runner.alarm <= now) this.attend(runner)
    // The calls whose waits are over go on in microtasks.
    while (this.runners.some(({ moving }) => moving)) {
      found = true
      await undefined
    }
    return this.place() || found
  }
  private isRung(rings: number): boolean {
    for (let i = 0; i < this.spins; i++) {
      if (Atomics.load(this.bell, Bell.Rings) !== rings) return true
      pause()
    }
    return false
  }
  /**
   * Somebody waits for a program that this Worker compiles, or for something that the page sends. The message can come a
   * little after the ring that announces it, and only a turn of the event loop lets it in.
   */
  private get isLoading(): boolean {
    if (this.preparing > 0 || this.unplaced.some(({ adapter }) => !this.adapters.has(adapter)))
      return true
    return (
      this.waiting.size > 0 &&
      Array.from(this.programs.values()).some(({ work }) => work !== undefined)
    )
  }
  private sleep(rings: number): void {
    const { bell, kernel } = this
    let limit =
      this.isLoading || this.runners.some(({ isStarting }) => isStarting)
        ? LOADING_NAP_MS
        : this.napMs
    this.napMs = Math.min(this.napMs * 2, LONGEST_NAP_MS)
    for (const { p } of this.waiting.values()) limit = Math.min(limit, p.until - performance.now())
    for (const { alarm } of this.runners) limit = Math.min(limit, alarm - performance.now())
    kernel.helpStarving()
    const before = kernel.doing(Doing.Sleep)
    Atomics.store(bell, Bell.Asleep, Flag.Up)
    if (limit > 0) sleep(bell, Bell.Rings, rings, limit)
    Atomics.store(bell, Bell.Asleep, Flag.Down)
    kernel.doing(before)
  }
  private turn(): Promise<void> {
    const { askTurn } = this.options
    return new Promise((resolve) => {
      this.turned = () => {
        this.turnAt = performance.now()
        resolve()
      }
      if (askTurn) askTurn(this.turned)
      else this.turns.ask()
    })
  }
  /** Something woke processes of this Worker, or gave it one. */
  private look(): boolean {
    let found = false
    for (const { p } of Array.from(this.waiting.values())) {
      if (this.kernel.proc(p.slot, P.Wake) === p.seen) continue
      found = true
      this.woken(p.slot)
    }
    for (const runner of Array.from(this.runners)) {
      if (!runner.task) continue
      this.attend(runner)
      // Its program runs, and has nothing here that would have to be finished first.
      if (!runner.busy && this.calls.gone(runner.task)) this.leave(runner, LEAVE)
    }
    return this.takeGiven() || found
  }
  private attend(runner: Runner): void {
    const { words, task, heard } = runner
    if (!task) return
    const isUp = this.calls.gone(task) || this.calls.deliverable(task)
    Atomics.store(words, L.Attention, isUp ? Flag.Up : Flag.Down)
    runner.heard = this.kernel.proc(task.slot, P.Wake)
    if (runner.heard === heard) return
    Atomics.add(words, L.News, 1)
    Atomics.notify(words, L.News)
  }

  // Calls

  private answer(runner: Runner): void {
    const { words, wide } = runner
    const index = words[L.Import]!
    runner.busy = true
    if (!runner.began) return this.begin(runner)
    if (index === Special.Handled) return this.handled(runner, words[L.Args]!)
    if (index === Special.Ended) return this.ended(runner)
    const served = runner.served[index]
    if (!served) return this.leave(runner, new Error(`call ${index}`))
    try {
      this.serve(runner, served, argumentsOf(served.shape, words, wide))
    } catch (error) {
      this.leave(runner, error)
    }
  }
  /** Its first word. No code of the program has run yet, so this is true. */
  private begin(runner: Runner): void {
    runner.began = true
    if (runner.words[L.Import] !== Special.Begins) return this.refused(runner)
    hasBegun(this.kernel, runner.task!.slot)
    this.done(runner, 0)
  }
  private refused(runner: Runner): void {
    const { words, lane, adapter } = runner
    const p = runner.task!
    const length = Math.min(words[L.Args]!, REASON_BYTES)
    const text = new Uint8Array(lane.window).slice(WINDOW_START, WINDOW_START + length)
    const why = new TextDecoder().decode(text)
    this.own.onRefused({ program: this.nameOf(p), adapter, why })
    // Whoever has killed it meanwhile hears that.
    if (!this.calls.gone(p)) p.over = this.notBegun(p, ENOEXEC)
    this.leave(runner, LEAVE)
  }
  private nameOf({ slot }: Task): string {
    return this.kernel.commands.of(slot).path
  }
  /**
   * Makes a call, with whatever is in front of it. One that seldom waits is made again as a whole after its wait, because
   * an `open` may only then come to its second half, and that waits too.
   */
  private serve(runner: Runner, served: Served, args: readonly (number | bigint)[]): void {
    const now = served.call(...args) as number
    const late = this.takeLate()
    if (this.options.traceLanes) this.trace(runner, served.name, args, late ?? now)
    if (!late) return this.done(runner, now)
    late
      .then((result) =>
        result === BLOCK ? this.serve(runner, served, args) : this.done(runner, result),
      )
      .catch((error: unknown) => this.leave(runner, error))
  }
  /** Whatever a call has noted on its seat ends with it, or the next one would take it for its own. */
  private done(runner: Runner, result: number): void {
    clearSeat(runner.seat!)
    this.reply(runner, Reply.Done, result)
  }
  /** The answer that the call which has just returned will have later. */
  private takeLate(): Promise<number> | undefined {
    const { late } = this
    this.late = undefined
    return late
  }
  private trace(
    { lane, task }: Runner,
    name: string,
    args: readonly (number | bigint)[],
    result: Answer,
  ): void {
    const texts = args.flatMap((at) =>
      typeof at === "number" && at >= 8 && at < 4096
        ? [
            new TextDecoder()
              .decode(new Uint8Array(lane.window).slice(at, at + 24))
              .replace(/[^ -~]+/g, "."),
          ]
        : [],
    )
    console.log(
      `${task?.pid} ${name}(${args.join(", ")}) = ${typeof result === "number" ? result : "waits"} ${texts.join(" ")}`,
    )
  }
  private reply(runner: Runner, reply: Reply, result: number): void {
    const { words } = runner
    this.attend(runner)
    words[L.Reply] = reply
    words[L.Result] = result
    runner.busy = false
    runner.moving = false
    Atomics.store(words, L.Turn, Turn.Program)
    if (Atomics.load(words, L.Asleep) !== Flag.Down) Atomics.notify(words, L.Turn)
  }
  private handled(runner: Runner, flags: number): void {
    const done = runner.handling.pop()
    if (!done) return this.leave(runner, new Error("no handler ran"))
    runner.moving = true
    done(flags)
  }
  private ended(runner: Runner): void {
    const signal = runner.words[L.Args]!
    if (this.options.traceLanes)
      console.log(`${runner.task?.pid} ends, signal ${signal}, status ${runner.words[L.Args + 2]!}`)
    runner.task!.over ??= signal === 0 ? exited(runner.words[L.Args + 2]!) : signaled(signal)
    this.leave(runner, LEAVE)
  }
  /** The process is over, or goes on with another program. */
  private leave(runner: Runner, error: unknown): void {
    const p = runner.task
    if (!p) return
    this.conclude(p, error)
    runner.task = undefined
    this.waiting.delete(p.slot)
    this.reply(runner, Reply.Gone, 0)
    this.runners.splice(this.runners.indexOf(runner), 1)
    this.own.onSpent(runner.number)
    if (p.over !== undefined) this.finish(p)
    else this.forgetTask(p)
  }

  // Waiting

  private runnerOf(p: Task): Runner | undefined {
    return this.runners.find(({ task }) => task === p)
  }
  private wait(p: Task): Promise<void> {
    p.seen = this.kernel.parkedAt
    const runner = this.runnerOf(p)
    return new Promise((resolve) => {
      if (runner) runner.moving = false
      const go = (): void => {
        if (runner) runner.moving = true
        p.deadline = Infinity
        resolve()
      }
      this.waiting.set(p.slot, { p, go })
      if (this.kernel.proc(p.slot, P.Wake) !== p.seen) this.woken(p.slot)
    })
  }
  private woken(slot: number): void {
    const waiter = this.waiting.get(slot)
    this.waiting.delete(slot)
    waiter?.go()
  }
  tick(p: Task): number {
    return this.calls.gone(p) ? GONE : 0
  }
  /** Signal handlers run in the program, while its call waits here. */
  private async dispatch(runner: Runner, p: Task): Promise<number> {
    this.kernel.critical(p.slot, 1)
    try {
      return await new Promise<number>((resolve) => {
        runner.handling.push(resolve)
        this.reply(runner, Reply.Handle, 0)
      })
    } finally {
      this.kernel.endDispatch(p.slot)
    }
  }

  // Programs

  private takeGiven(): boolean {
    const { kernel } = this
    let found = false
    for (let slot = kernel.nextJob(false); slot !== NONE; slot = kernel.nextJob(false)) {
      const job = kernel.takeJob(slot)
      const p = this.adoptTask(slot)
      const [argv, environ] = unpack(unpackState(kernel.data(job.block, job.bytes), p))
      kernel.finishJob(slot)
      p.argv = argv
      p.environ = environ
      void this.makeReady(p)
      found = true
    }
    return found
  }
  /** Compiles the program of `p`. Which adapter that has is asked of the open file again: somebody may have written to it since. */
  private async makeReady(p: Task): Promise<void> {
    const file = this.fileFor(p.slot)
    if (!file || file.adapter === NO_ADAPTER) return this.failStart(p, ENOEXEC)
    const program = this.knownIn(this.stat) ?? this.programIn(file.key)
    this.preparing++
    const errno = await this.compiledFrom(p, program, file)
    this.preparing--
    file.forget()
    this.kernel.closeProgram(p.slot)
    if (errno !== 0) return this.failStart(p, errno)
    this.unplaced.push({ p, program: program.toRun, adapter: file.adapter })
    this.keepSpare()
  }
  /** 0 when `program` is compiled or `p` was ended meanwhile, or why it can't be. */
  private async compiledFrom(p: Task, program: Program, file: ProgramFile): Promise<number> {
    let waits = this.prepared(p, { file }, program.toRun)
    while (waits === BLOCK && !this.calls.gone(p)) {
      await this.wait(p)
      waits = this.prepared(p, { file }, program.toRun)
    }
    if (program.toRun.module || this.calls.gone(p)) return 0
    return waits === 0 ? this.failureOf(program) : -waits
  }
  /** Give processes that wait for one a Worker. */
  private place(): boolean {
    let found = false
    for (const ready of this.unplaced.splice(0)) {
      const { p, program } = ready
      const runner = this.runners.find(({ task }) => task === undefined)
      const adapter = this.adapters.get(ready.adapter)
      if (this.calls.gone(p)) this.failStart(p, 0)
      else if (runner && adapter) this.assign(runner, p, program, adapter)
      else {
        this.unplaced.push(ready)
        continue
      }
      found = true
    }
    return found
  }
  private assign(runner: Runner, p: Task, program: Program, adapter: NumberedAdapter): void {
    const wanted = program.wanted.concat(ALWAYS)
    const { seat, guest, imports } = makePlace({ wanted }, this.calls, this.placement)
    guest.bind({ buffer: runner.lane.window } as unknown as WebAssembly.Memory)
    seat.proc = p
    p.isWatched = guest.isShared
    p.hears = true
    seat.dispatch = async () => {
      const flags = await this.dispatch(runner, p)
      if (flags === (Handled.NOBODY as number)) seat.dispatch = undefined
      return flags
    }
    runner.task = p
    runner.adapter = adapter.number
    runner.seat = seat
    runner.served = wanted.map(({ module, name }) => {
      const shape = SHAPES.get(`${module}.${name}`)
      return (
        shape && {
          name,
          shape,
          call: (imports[module] as Record<string, unknown>)[name] as LaneImport,
        }
      )
    })
    this.attend(runner)
    if (adapter.connects) this.askForPort(runner, p)
    const start: RunnerStart = {
      name: this.nameOf(p),
      module: program.module!,
      outside: program.outside,
      adapter,
      argv: p.argv,
      environ: p.environ,
    }
    runner.start(start)
    this.keepSpare()
  }
  private askForPort({ number: runner, adapter }: Runner, p: Task): void {
    this.own.onStarting({ runner, adapter, pid: p.pid, parentPid: this.calls.ppid(p) })
  }
  protected await(p: Task, program: Program, bytes: () => Uint8Array): number {
    this.load(program, bytes())
    return this.waitFor(p, program)
  }
  protected awaitCompanion(p: Task, program: Program): number {
    this.loadCompanion(program)
    return this.waitFor(p, program)
  }
  /** No program runs in this Worker. */
  protected override mustLeave(): boolean {
    return true
  }
  protected started(): never {
    return this.enter()
  }
  protected compileFor(): never {
    return this.enter()
  }
  protected startCommand(): never {
    return this.enter()
  }
  protected enter(): never {
    throw new Error("no program runs here")
  }
  protected dispatcher(): never {
    return this.enter()
  }
  protected askJobs(): void {}
  protected alone(): boolean {
    return true
  }
  protected isCrowded(): boolean {
    return false
  }
  protected comesFirst(): boolean {
    return false
  }
  protected missed(): void {
    this.kernel.demandWorker()
  }
  protected get hasRunning(): boolean {
    return false
  }
}

/** The arguments of a call, copied out of the lane, which the program may go on writing. */
const argumentsOf = (shape: Shape, words: Int32Array, wide: BigInt64Array): (number | bigint)[] =>
  shape.wide.map((isWide, i) => {
    const at = L.Args + i * WORDS_PER_ARGUMENT
    return isWide ? wide[at / WORDS_PER_ARGUMENT]! : words[at]!
  })
/** What the letters of `abi/gate.ts` do to an argument. There a Wasm function does it. */
const CHANGES: Readonly<Record<string, (value: number | bigint) => readonly (number | bigint)[]>> =
  {
    i: (value) => [value],
    I: (value) => [value],
    n: (value) => [Number(BigInt.asIntN(32, value as bigint))],
    f: (value) => [Number(value)],
    x: () => [],
  }
function adapted(signature: string, call: LaneImport): LaneImport {
  if (!/[nfx]/.test(signature)) return call
  const changes = Array.from(signature, (letter) => CHANGES[letter]!)
  return (...args) => call(...args.flatMap((value, i) => changes[i]!(value)))
}
