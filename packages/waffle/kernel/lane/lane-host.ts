/**
 * The kernel's end of all lanes. It is a host like the others and has the tables, but its programs run in Workers that
 * have only a lane. The imports are the same functions that other programs call: here the window is the memory they see.
 */
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { BLOCK, GONE, type StringBlock } from "../abi/calls.ts"
import { LEAVE } from "../abi/trap.ts"
import { EAGAIN, Signal } from "../abi/wire.ts"
import {
  type BlockingImport,
  causeOf,
  ENDLESS,
  clearSeat,
  endLeft,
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
  hasBegun,
  isBeginning,
  type LanesInRust,
  NONE,
  notStarted,
  P,
  signaled,
  type Task,
  sleep,
} from "../core.ts"
import { ofShared } from "../../store/clock.ts"
import type { OutsideMemory } from "../worker/first-memory.ts"
import { unpack, unpackState } from "../worker/hand-over.ts"
import { Host } from "../worker/host.ts"
import type { HostOptions } from "../worker/options.ts"
import { makePlace, type Program } from "../worker/program.ts"
import type { SystemImage } from "../late/system-image.ts"
import { Turns } from "../worker/turns.ts"
import { WorkerStarts } from "../worker-starts.ts"
import {
  Bell,
  FAULT,
  Flag,
  Handled,
  L,
  type LaneBuffers,
  makeLane,
  Reply,
  Special,
  Turn,
  WORDS_PER_ARGUMENT,
} from "./layout.ts"
import type { RunnerInit, RunnerLost } from "./messages.ts"
import { ALWAYS, type Shape, SHAPES } from "./shapes.ts"

/** Longest sleep while a program is being compiled here. */
const LOADING_NAP_MS = 1
/** How often messages get a turn while there is always something to do. */
const TURN_MS = 5
/**
 * A program can make a ring go unheard, but only one that comes while this Worker is about to sleep. So its first sleep after
 * something to do is short, and each further one is twice as long as the last.
 */
const FIRST_NAP_MS = 10
const LONGEST_NAP_MS = 1000
/** So many signal handlers inside each other fill the stack on Linux, whose frame for one has 1 to 3 KiB. */
const MOST_HANDLERS = 2000
const SPINS = 2000
const CANNOT_START = 126
/** How a call ends whose signal handler has jumped out. Nobody waits for its result any more. */
const JUMPED = new Error("the program has jumped out of a signal handler")
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/** To the Worker of a program, once. */
export interface RunnerStart {
  readonly name: string
  readonly module: WebAssembly.Module
  /** The memory that its instance gets. */
  readonly outside: OutsideMemory | undefined
  /** Where its adapter is. */
  readonly adapter: string | undefined
  readonly argv: StringBlock
  readonly environ: StringBlock
}
export interface LaneOptions extends HostOptions {
  /** The page is to start a Worker for a program that comes later. */
  readonly onWanted: (runner: number, init: RunnerInit) => void
  /** This runner is used up, and its Worker may be ended at once: it never had anything of others. */
  readonly onSpent: (runner: number) => void
  /** How many Workers wait for a program. */
  readonly spare: number
  /** How long to look for the next call before going to sleep, in tries. */
  readonly spins?: number
  /** Makes the calls that are in Rust, in a Worker that has a core for them. */
  readonly LaneCore?: typeof LanesInRust | undefined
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

interface Handling {
  returned(flags: number): void
  jumped(): void
}

class Runner {
  readonly words: Int32Array
  readonly wide: BigInt64Array
  /** A call is being answered, so it is not the program's turn whatever the lane says. */
  busy = false
  /** Its program has made a call, so the message that starts it has arrived. */
  began = false
  /** Its wait is over, and its call has neither been answered nor begun to wait again. */
  moving = false
  /** The calls that wait for the program's signal handlers, the innermost last. */
  readonly handling: Handling[] = []
  task: Task | undefined
  seat: Seat<Task> | undefined
  /** Its program counts as running, so a stop is only reported once this Worker takes that back. */
  runs = false
  /** The wake word of its process, as the program last heard of it. */
  heard = 0
  /** When a file that its program has only looked at gets ready by itself, such as a timer. */
  readyAt = Infinity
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
  /** When the program has to hear its alarm or of such a file. During a call `until` of its task says when to look again. */
  get due(): number {
    return this.busy || !this.task ? Infinity : Math.min(this.task.alarm, this.readyAt)
  }
  start(start: RunnerStart): void {
    this.port.postMessage(start)
  }
  /** The program has jumped out of the innermost handler. It says itself how many there are, so that can be any number. */
  get hasJumped(): boolean {
    return this.handling.length > Math.max(0, this.words[L.Depth]!)
  }
  get asks(): boolean {
    return !this.busy && this.task !== undefined && Atomics.load(this.words, L.Turn) === Turn.Kernel
  }
}
interface Waiter {
  readonly p: Task
  readonly runner: Runner
  readonly go: () => void
}

export class LaneHost extends Host {
  protected readonly placement: Placement<Task>
  protected readonly entrance = undefined
  private readonly bell: Int32Array
  private readonly runners: Runner[] = []
  private readonly starts = new WorkerStarts()
  /** There are fewer spare Workers than there should be, until a pause is over. */
  private isShort = false
  private nextRunner = 0
  /** Processes that wait for a runner or for their program. */
  private readonly starting: Task[] = []
  private readonly waiting = new Map<number, Waiter>()
  private turned = (): void => {}
  private readonly turns = new Turns(() => this.turned())
  private turnAt = 0
  private workedAt = 0
  /** How long the next sleep may be. */
  private napMs = FIRST_NAP_MS
  private seenWake: number
  /**
   * This Worker itself woke one of its processes, or gave it a program. Only others change its wake word. True at first,
   * because it may have been given a program before it was there to see that word change.
   */
  private isOwnWake = true
  /** Those that waited here and were woken from here. They go on after the call that woke them, not in the middle of it. */
  private readonly wokenHere: number[] = []
  private readonly spins: number
  /**
   * The answer of the call that was just made, when it has to wait. Between the lane and a call there may be a function in
   * Wasm, as in front of those with many arguments, and that would make a number of the promise.
   */
  private late: Promise<number> | undefined
  /** Makes the calls that are in Rust. */
  private readonly rust: LanesInRust | undefined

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
    const waits = promisedWaits<Task>(this.calls, (p) => this.wait(p))
    const { whole, again } = waits
    const note = (answer: Promise<number>): number => {
      this.late = answer
      return WAITS
    }
    const { core } = this
    if (core?.modules.lanes && own.LaneCore)
      this.rust = new own.LaneCore(core, core.modules.lanes, this.calls, waits, {
        note,
        take: () => this.takeLate(),
      })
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
        return typeof answer === "number" ? answer : note(answer)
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
      if (this.waiting.has(slot)) this.wokenHere.push(slot)
      else this.isOwnWake = true
    }
  }
  /**
   * Has Workers ready for the next programs. The channel to each is made here, and this end never moves: Firefox loses
   * messages of a port that came from elsewhere, when the object it had there is cleaned up.
   */
  private keepSpare(): void {
    this.isShort = !this.starts.isPossible
    if (this.isShort) return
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
      this.starts.succeeded()
    }
  }

  /**
   * One that has lived takes its program with it. If it had none, another one comes after a pause, because that could end the
   * same way. When the page could not make it and there is no other, whoever waits for one ends, and the next program makes the
   * page try again.
   */
  lose({ lost: number, hasLived }: RunnerLost): void {
    const lost = this.runners.find((runner) => runner.number === number)
    if (!lost) return
    if (hasLived && lost.task) return void this.kernel.kill(lost.task.pid, Signal.KILL)
    this.runners.splice(this.runners.indexOf(lost), 1)
    if (hasLived) {
      this.starts.lost(undefined)
      return this.keepSpare()
    }
    const hasOther = this.runners.some(({ task }) => !task)
    for (const p of (lost.task ? [lost.task] : []).concat(
      hasOther ? [] : this.starting.splice(0),
    )) {
      p.next = undefined
      if (!this.calls.gone(p)) p.over = this.notBegun(p)
      this.conclude(p, LEAVE)
      this.finish(p)
    }
  }

  private notBegun({ slot }: Task): number {
    return isBeginning(this.kernel, slot) ? notStarted(EAGAIN) : exited(CANNOT_START)
  }

  // The loop

  async open(): Promise<never> {
    this.keepSpare()
    for (;;) {
      const rings = Atomics.load(this.bell, Bell.Rings)
      if ((await this.work()) || this.isRung(rings)) {
        if (this.workedAt - this.turnAt > TURN_MS) await this.turn()
        continue
      }
      await this.turn()
      // What that turn brought, such as a program from the page, has rung no bell.
      if (await this.work()) continue
      this.sleep(rings)
    }
  }
  private async work(): Promise<boolean> {
    let found = false
    for (const runner of Array.from(this.runners)) {
      if (!runner.asks) continue
      found = true
      this.answer(runner)
    }
    for (const slot of this.wokenHere) this.woken(slot)
    this.wokenHere.length = 0
    if (this.isOwnWake || this.kernel.workerWake !== this.seenWake) {
      this.isOwnWake = false
      this.seenWake = this.kernel.workerWake
      found = this.look() || found
    }
    const now = performance.now()
    this.workedAt = now
    if (this.isShort) this.keepSpare()
    for (const { p } of Array.from(this.waiting.values())) if (p.until <= now) this.woken(p.slot)
    // One that computes makes no call in which it would hear its alarm.
    for (const runner of this.runners) if (runner.due <= now) this.hear(runner, now)
    // The calls whose waits are over go on in microtasks.
    while (this.runners.some(({ moving }) => moving)) {
      found = true
      await undefined
    }
    // A child that has just ended, for example, woke its parent. That rings no bell, so nothing would end a sleep now.
    found = this.place() || found || this.isOwnWake || this.wokenHere.length > 0
    if (found) this.napMs = FIRST_NAP_MS
    return found
  }
  private isRung(rings: number): boolean {
    for (let i = 0; i < this.spins; i++) {
      if (Atomics.load(this.bell, Bell.Rings) !== rings) return true
      pause()
    }
    return false
  }
  /**
   * Somebody waits for a program that this Worker compiles, whoever it is from, or for one that the page sends. That message
   * can come a little after the ring that announces it. Only turns of the event loop let any of this in.
   */
  private get isLoading(): boolean {
    return (
      this.starting.some(({ next }) => !next!.module && !next!.failure) ||
      Array.from(this.waiting.values()).some(({ p }) => p.awaited?.work !== undefined)
    )
  }
  private sleep(rings: number): void {
    const { bell, kernel } = this
    let limit =
      this.isLoading || this.runners.some(({ isStarting }) => isStarting)
        ? LOADING_NAP_MS
        : this.napMs
    this.napMs = Math.min(this.napMs * 2, LONGEST_NAP_MS)
    const now = performance.now()
    for (const { p } of this.waiting.values()) limit = Math.min(limit, p.until - now)
    for (const { due } of this.runners) limit = Math.min(limit, due - now)
    if (this.isShort) limit = Math.min(limit, this.starts.possibleAt - now)
    kernel.helpStarving()
    const before = kernel.doing(Doing.Sleep)
    if (limit > 0 && !this.isNeeded) sleep(bell, Bell.Rings, rings, limit)
    kernel.doing(before)
  }
  /** Something came since this Worker looked. The bell should say so too, but programs write there. */
  private get isNeeded(): boolean {
    return this.kernel.workerWake !== this.seenWake || this.runners.some(({ asks }) => asks)
  }
  private turn(): Promise<void> {
    const { askTurn } = this.options
    this.standAllStill()
    return new Promise((resolve) => {
      this.turned = () => {
        this.turnAt = performance.now()
        resolve()
      }
      if (askTurn) askTurn(this.turned)
      else this.turns.ask()
    })
  }
  /**
   * Nobody wakes a program to stop it when it counts as running. So here all say that they stand still, and whoever has stopped
   * one hears of it. None is in the middle of a call now: each computes or waits.
   */
  private standAllStill(): void {
    for (const runner of this.runners) {
      const { task, runs } = runner
      if (!task || !runs) continue
      runner.runs = false
      this.standStill(task)
      this.attend(runner)
    }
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
  /**
   * Has a program that computes make a call when there is something for it, or when it is stopped, for that call holds it.
   * Right after a call, `runs` is still true. Then a stop can wait for the next call or turn, and nobody has to look for one.
   */
  private attend(runner: Runner): void {
    const { words, task, heard, runs } = runner
    if (!task) return
    const isUp =
      this.calls.gone(task) ||
      this.calls.deliverable(task) ||
      (!runs && this.kernel.isStopped(task.slot))
    Atomics.store(words, L.Attention, isUp ? Flag.Up : Flag.Down)
    runner.heard = this.kernel.proc(task.slot, P.Wake)
    if (runner.heard !== heard) this.tellNews(runner)
  }
  /** What comes with time has woken nobody. */
  private hear(runner: Runner, now: number): void {
    if (runner.readyAt <= now) this.tellNews(runner)
    this.attend(runner)
  }
  private tellNews(runner: Runner): void {
    runner.readyAt = Infinity
    Atomics.add(runner.words, L.News, 1)
    Atomics.notify(runner.words, L.News)
  }

  // Calls

  private answer(runner: Runner): void {
    const p = runner.task!
    runner.busy = true
    if (!runner.began) hasBegun(this.kernel, p.slot)
    runner.began = true
    if (this.mayGoOn(runner, p)) return this.perform(runner)
    this.holdBack(runner, p).catch((error: unknown) => this.leave(runner, error))
  }
  /**
   * A stop holds a program here at its next call, for others see nothing of it but its calls. To say for each call that it runs,
   * and then that it stands still, would cost as much as the shortest ones do. So it counts as running until the next turn.
   */
  private mayGoOn(runner: Runner, p: Task): boolean {
    if (!runner.runs || this.kernel.isStopped(p.slot)) runner.runs = this.mayRun(p)
    return runner.runs
  }
  private async holdBack(runner: Runner, p: Task): Promise<void> {
    await this.wait(p)
    if (this.calls.gone(p)) return this.leave(runner, LEAVE)
    this.perform(runner)
  }
  private perform(runner: Runner): void {
    const { words, wide } = runner
    if (runner.hasJumped) return this.dropCall(runner)
    const index = words[L.Import]!
    try {
      if (index === Special.Handled) return this.handled(runner, words[L.Args]!)
      if (index === Special.Ended) return this.ended(runner)
      const served = runner.served[index]
      if (!served) return this.leave(runner, new Error(`call ${index}`))
      this.serve(runner, served, argumentsOf(served.shape, words, wide))
    } catch (error) {
      this.leave(runner, error)
    }
  }
  /** The call that waits for the innermost handler is over. It says so in a microtask, and then the program's new call is made. */
  private dropCall(runner: Runner): void {
    runner.moving = true
    runner.handling.pop()!.jumped()
  }
  private rejected(runner: Runner, error: unknown): void {
    if (error !== JUMPED) return this.leave(runner, error)
    if (!runner.task) return
    endLeft(runner.seat!)
    this.perform(runner)
  }
  /**
   * Makes a call, with whatever is in front of it. One that seldom waits is made again as a whole after its wait, because
   * an `open` may only then come to its second half, and that waits too.
   */
  private serve(runner: Runner, served: Served, args: readonly (number | bigint)[]): void {
    this.kernel.soonest = Infinity
    const now = served.call(...args) as number
    const late = this.takeLate()
    const { soonest } = this.kernel
    if (soonest !== Infinity) runner.readyAt = Math.min(runner.readyAt, ofShared(soonest))
    if (this.options.traceLanes) this.trace(runner, served.name, args, late ?? now)
    if (!late) return this.done(runner, now)
    late
      .then((result) =>
        result === BLOCK ? this.serve(runner, served, args) : this.done(runner, result),
      )
      .catch((error: unknown) => this.rejected(runner, error))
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
    const call = runner.handling.pop()
    if (!call) return this.leave(runner, new Error("no handler ran"))
    runner.moving = true
    call.returned(flags)
  }
  private ended(runner: Runner): void {
    const signal = runner.words[L.Args]!
    if (this.options.traceLanes)
      console.log(
        `${runner.task?.pid} ends, signal ${signal}, status ${runner.words[L.Args + WORDS_PER_ARGUMENT]!}`,
      )
    runner.task!.over ??= endOf(signal, runner.words[L.Args + WORDS_PER_ARGUMENT]!)
    this.leave(runner, LEAVE)
  }
  /** The process is over, or goes on with another program. */
  private leave(runner: Runner, error: unknown): void {
    const p = runner.task
    if (!p) return
    // First, because what follows throws in a Worker that was told to stop, and `work` waits for whoever is moving.
    runner.moving = false
    this.conclude(p, runner.seat ? causeOf(runner.seat, error) : error)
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
      // It has left, and nobody goes on with its call.
      if (!runner) return
      runner.moving = false
      const go = (): void => {
        runner.moving = true
        p.deadline = Infinity
        this.kernel.wakesUp(p.slot)
        resolve()
      }
      this.kernel.fallsAsleep(p.slot, p.seen)
      this.waiting.set(p.slot, { p, runner, go })
      if (this.kernel.proc(p.slot, P.Wake) !== p.seen) this.woken(p.slot)
    })
  }
  private woken(slot: number): void {
    const waiter = this.waiting.get(slot)
    if (!waiter) return
    const { p, runner, go } = waiter
    if (!this.mayGoOn(runner, p)) {
      // It is stopped. What it waited for can wait until it goes on, and that is another wake-up.
      p.seen = this.kernel.parkedAt
      p.deadline = Infinity
      return
    }
    this.waiting.delete(slot)
    go()
  }
  tick(p: Task): number {
    if (this.kernel.isStopped(p.slot)) return this.kernel.blockWhileStopped(p.slot)
    return this.calls.gone(p) ? GONE : 0
  }
  /** Signal handlers run in the program, while its call waits here. */
  private async dispatch(runner: Runner, p: Task): Promise<number> {
    if (runner.handling.length >= MOST_HANDLERS) {
      p.over ??= signaled(Signal.SEGV)
      throw LEAVE
    }
    this.kernel.critical(p.slot, 1)
    try {
      return await new Promise<number>((resolve, reject) => {
        runner.handling.push({ returned: resolve, jumped: () => reject(JUMPED) })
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
      p.next = this.programs.of(job.module)
      this.starting.push(p)
      found = true
    }
    if (found) this.keepSpare()
    return found
  }
  /** Give processes that wait for one a Worker. */
  private place(): boolean {
    let found = false
    for (const p of this.starting.splice(0)) {
      const runner = this.runners.find(({ task }) => task === undefined)
      if (this.calls.gone(p)) {
        p.next = undefined
        this.conclude(p, LEAVE)
        this.finish(p)
      } else if (runner && p.next!.module) this.assign(runner, p, p.next!)
      else {
        this.starting.push(p)
        continue
      }
      found = true
    }
    return found
  }
  private assign(runner: Runner, p: Task, program: Program): void {
    const wanted = program.wanted.concat(ALWAYS)
    const { seat, guest, imports } = makePlace({ wanted }, this.calls, this.placement)
    p.next = undefined
    guest.bind({ buffer: runner.lane.window } as unknown as WebAssembly.Memory)
    seat.proc = p
    this.rust?.join(imports, seat, runner.lane.window)
    p.isWatched = guest.isShared
    p.hears = true
    seat.dispatch = async () => {
      const flags = await this.dispatch(runner, p)
      if (flags === (Handled.NOBODY as number)) seat.dispatch = undefined
      return flags
    }
    runner.task = p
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
    const start: RunnerStart = {
      name: program.name,
      module: program.module!,
      outside: program.outside,
      adapter: this.own.adapters?.[program.name],
      argv: p.argv,
      environ: p.environ,
    }
    runner.start(start)
    this.keepSpare()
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
  protected launchWithRoom(): never {
    return this.enter()
  }
  protected goOnWithRoom(): never {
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

/** The program writes both words itself. Its Worker reports no signal but the one for a full stack, so any other is a fault. */
function endOf(signal: number, code: number): number {
  if (signal === 0) return exited(code)
  return signal === (Signal.SEGV as number) ? signaled(signal) : exited(FAULT)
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
