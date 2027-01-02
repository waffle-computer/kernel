/**
 * The kernel's end of all lanes. It is a host like the others and has the tables, but its programs run in Workers that
 * have only a lane. The imports are the same functions that other programs call: here the window is the memory they see.
 */
import { deadlineOf, type Task } from "../worker/task/task.ts"
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { BLOCK, GONE, type StringBlock } from "../abi/calls.ts"
import { LEAVE } from "../abi/trap.ts"
import { EAGAIN, ENOEXEC, ENOMEM, Signal } from "../abi/wire.ts"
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
import type { Binding } from "../worker/task/binding.ts"
import type { LanesInRust } from "../core.ts"
import { Doing, exited, NONE, P, signaled } from "../tables/layout.ts"
import { isBeginning, parentPid } from "../tables/apps.ts"
import { notStarted } from "../abi/child-status.ts"
import { sleep } from "../tables/sleep.ts"
import { ofShared } from "../../store/clock.ts"
import type { OutsideMemory } from "../worker/first-memory.ts"
import { unpack, unpackState } from "../worker/hand-over.ts"
import { Host } from "../worker/host.ts"
import type { Waiting } from "../worker/instances/memory-budget.ts"
import type { HostOptions } from "../worker/options.ts"
import { answeredHere, type Program } from "../worker/program.ts"
import type { ProgramFile } from "../worker/program-file.ts"
import { NO_ADAPTER } from "../late/adapted.ts"
import type { SystemImage } from "../late/system-image.ts"
import { mappedFiles } from "../mapped-files.ts"
import { Turns } from "../worker/turns.ts"
import { WorkerStarts } from "../worker-starts.ts"
import type { NumberedAdapter } from "./adapters.ts"
import { Handing } from "./handing.ts"
import {
  Bell,
  FAULT,
  Flag,
  Handled,
  L,
  type LaneBuffers,
  makeLane,
  REASON_BYTES,
  Reply,
  Special,
  TRY_AGAIN,
  Turn,
  WINDOW_START,
  WORDS_PER_ARGUMENT,
} from "./layout.ts"
import type { RefusedStart, RunnerInit, RunnerLost, Starting } from "./messages.ts"
import { AheadRoom } from "./ahead-room.ts"
import { WindowGuest } from "./window-guest.ts"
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
/** What `room` hears for a program whose own Worker has asked the engine. */
const NO_MEMORY = new RangeError("the engine has no memory for a program with an adapter")
/** How a call ends whose signal handler has jumped out. Nobody waits for its result any more. */
const JUMPED = new Error("the program has jumped out of a signal handler")
const pause: () => void = (Atomics as unknown as { pause?: () => void }).pause ?? (() => {})

/** To the Worker of a program, once. */
export interface RunnerStart {
  /** The path that it was started by, for reports. */
  readonly name: string
  readonly module: WebAssembly.Module
  /** The memory that its instance gets. */
  readonly outside: OutsideMemory | undefined
  readonly adapter: NumberedAdapter
  readonly argv: StringBlock
  readonly environ: StringBlock
}
/** To the same Worker while it waits: the URL of the adapter that its program will have. */
export interface AdapterAhead {
  readonly ahead: string
}
export type ToWaiting = RunnerStart | AdapterAhead
export interface LaneOptions extends HostOptions {
  /** The page is to start a Worker for a program that comes later. */
  readonly onWanted: (runner: number, init: RunnerInit) => void
  /** How a program gets to the Worker that waits for it. */
  readonly handing: Handing
  /** With `Handing.Page`: the page is to pass this on to the Worker of this runner, which it has or had. */
  readonly onGiven: (runner: number, given: ToWaiting) => void
  /** The page is to give this program a port. It waits for that, but whoever ends it does not. */
  readonly onStarting: (starting: Starting) => void
  /** This runner is used up, and its Worker may be ended at once: it never had anything of others. */
  readonly onSpent: (runner: number) => void
  readonly onRefused: (refused: RefusedStart) => void
  /** This adapter had no file any more, and now no start needs it either. */
  readonly onUnneeded: (adapter: number) => void
  /** How many Workers wait for the next program with each adapter. */
  readonly spare: number
  /** The page has had no adapter yet, so these Workers wait for the first one that comes. */
  readonly awaitsFirst: boolean
  /** How long to look for the next call before going to sleep, in tries. */
  readonly spins?: number
  /** Makes the calls of these programs that are the core's. */
  readonly LaneCore: typeof LanesInRust
  /** What it makes them with. The page sends that. */
  readonly module: WebAssembly.Module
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
  /** It has said whether it can run its program, after as many tries as it takes. */
  began = false
  /** What it waits for before another try, when the engine had no memory for its program. */
  readonly room: Waiting = { rounds: undefined }
  /** Its call goes on here, now or in microtasks: it has neither been answered nor begun to wait. */
  moving = false
  /** The calls that wait for the program's signal handlers, the innermost last. */
  readonly handling: Handling[] = []
  task: Task | undefined
  program: Program | undefined
  /** The path that its program was started by, for reports. */
  path = ""
  /** The number of the one that its program has or will have. Its Worker loads no other, because each can change the realm. */
  adapter = NO_ADAPTER
  seat: Seat<Task> | undefined
  /** What its program shows of its memory. */
  guest: WindowGuest | undefined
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
    private readonly give: (given: ToWaiting) => void,
  ) {
    this.words = new Int32Array(lane.control)
    this.wide = new BigInt64Array(lane.control)
  }
  /** Its program could still turn out not to run. */
  get isStarting(): boolean {
    return this.task !== undefined && !this.began
  }
  /** Its message is on the way, for which this Worker has to take turns of its event loop. */
  get isSent(): boolean {
    return this.isStarting && !this.busy
  }
  /** When the program has to hear its alarm or of such a file. During a call `until` of its task says when to look again. */
  get due(): number {
    return this.busy || !this.task ? Infinity : Math.min(this.task.alarm, this.readyAt)
  }
  /** Its Worker loads this one now, for the program that comes. */
  expect({ number, url }: NumberedAdapter): void {
    this.adapter = number
    this.give({ ahead: url })
  }
  start(start: RunnerStart): void {
    this.give(start)
  }
  /** The program has jumped out of the innermost handler. It says itself how many there are, so that can be any number. */
  get hasJumped(): boolean {
    return this.handling.length > Math.max(0, this.words[L.Depth]!)
  }
  get asks(): boolean {
    return !this.busy && this.task !== undefined && Atomics.load(this.words, L.Turn) === Turn.Kernel
  }
}
/** For the Workers that wait for programs with one adapter. */
class Supply {
  /** One that ends its Worker holds up no other. */
  readonly starts = new WorkerStarts()
  /** `undefined` is for the first one that comes. */
  constructor(readonly adapter?: NumberedAdapter) {}
}
interface Waiter {
  readonly p: Task
  /** None while its program is being compiled. */
  readonly runner: Runner | undefined
  readonly go: () => void
}
/** A process with a program that is compiled. It waits for a runner. */
interface Ready {
  readonly p: Task
  readonly program: Program
  readonly path: string
  readonly adapter: number
}

export class LaneHost extends Host {
  protected readonly placement: Placement<Task>
  protected readonly entrance = undefined
  private readonly bell: Int32Array
  private readonly runners: Runner[] = []
  /** By the number of the adapter. */
  private readonly supplies = new Map<number, Supply>()
  /** The numbers of those that no file has any more. */
  private readonly unused = new Set<number>()
  private readonly aheadRoom = new AheadRoom()
  /** There are fewer spare Workers than there should be, until a pause is over at this time. */
  private shortUntil = Infinity
  private nextRunner = 0
  private readonly unplaced: Ready[] = []
  /** They have no runner yet, because their programs are still being compiled. Each with the number of its adapter. */
  private readonly preparing = new Map<Task, number>()
  private readonly waiting = new Map<number, Waiter>()
  private turned = (): void => {}
  private readonly turns = new Turns(() => this.turned())
  private turnAt = 0
  private workedAt = 0
  /** How long the next sleep may be. */
  private napMs = FIRST_NAP_MS
  private seenWake: number
  /**
   * This Worker itself woke one of its processes, or gave it a program. Only others change its wake word. Or a wait
   * was over before it began. True at first, because it may have been given a program before it was there to see that word change.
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
  private readonly rust: LanesInRust

  constructor(
    binding: Binding,
    image: SystemImage,
    private readonly own: LaneOptions,
  ) {
    super(binding, image, own)
    const { kernel } = binding
    this.bell = kernel.bell!.words
    this.spins = own.spins ?? SPINS
    if (own.awaitsFirst) this.supplies.set(NO_ADAPTER, new Supply())
    this.seenWake = kernel.workerWake
    const waits = promisedWaits<Task>(this.calls, (p) => this.wait(p))
    const { whole, again } = waits
    const note = (answer: Promise<number>): number => {
      this.late = answer
      return WAITS
    }
    const later = { note, take: () => this.takeLate() }
    const files = mappedFiles(this.core)
    this.rust = new own.LaneCore(this.core, own.module, this.calls, waits, later, files)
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
      renew: () => 0,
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
   * Has Workers ready for the next programs, with their adapters: loading one can take longer than all the rest of a start.
   */
  private keepSpare(): void {
    this.shortUntil = Infinity
    for (const [number, supply] of this.supplies) {
      if (this.unused.has(number) && !this.isAwaited(number)) continue
      const { isPossible, possibleAt } = supply.starts
      if (isPossible) this.keepFor(number, supply)
      else this.shortUntil = Math.min(this.shortUntil, possibleAt)
    }
  }
  private keepFor(number: number, { adapter, starts }: Supply): void {
    const waiting = this.runners.filter(({ task }) => !task)
    // Those that can still get any.
    const open = adapter ? waiting.filter((each) => each.adapter === NO_ADAPTER) : []
    const ready = waiting.filter((each) => each.adapter === number)
    for (let missing = this.own.spare - ready.length; missing > 0; missing--) {
      const runner = open.pop() ?? this.newRunner()
      starts.succeeded()
      if (adapter) runner.expect(adapter)
    }
  }
  /** Whether a process waits for a Worker with this adapter, or will once its program is compiled. */
  private isAwaited(number: number): boolean {
    return (
      this.unplaced.some(({ adapter }) => adapter === number) ||
      Array.from(this.preparing.values()).includes(number)
    )
  }
  private newRunner(): Runner {
    const { spins, onWanted } = this.own
    const lane = makeLane(this.bell.buffer as SharedArrayBuffer)
    const number = this.nextRunner++
    const { give, port } = this.wayTo(number)
    const runner = new Runner(number, lane, give)
    this.runners.push(runner)
    onWanted(number, { lane, port, spins })
    return runner
  }
  /** Only the sending differs: what the Worker gets, and what it does with it, is the same. */
  private wayTo(number: number): { give: (given: ToWaiting) => void; port?: MessagePort } {
    const { handing, onGiven } = this.own
    if (handing === Handing.Page) return { give: (given) => onGiven(number, given) }
    // This end never moves: Firefox loses messages of a port that came from elsewhere, when the object it had there is cleaned up.
    const { port1, port2 } = new MessageChannelConstructor()
    return { give: (given) => port1.postMessage(given), port: port2 }
  }
  /** Nobody uses this one again, or for the first time. */
  private letGo(runner: Runner): void {
    this.runners.splice(this.runners.indexOf(runner), 1)
    this.own.onSpent(runner.number)
  }

  /** The page tells of each before a file has it. The message may come after the first process that needs it. */
  hearOf(adapter: NumberedAdapter): void {
    this.supplies.delete(NO_ADAPTER)
    this.supplies.set(adapter.number, new Supply(adapter))
    // No Worker waits for its programs yet.
    this.shortUntil = -Infinity
  }
  /** No file has this one any more, and none ever gets it again. A start that is under way may still need it. */
  forget(adapter: number): void {
    this.unused.add(adapter)
  }
  /** Ends the Workers that wait for programs which can't come any more. The page has to know an adapter for as long as it can fail. */
  private dropUnused(): void {
    for (const number of this.unused) {
      const theirs = this.runners.filter(({ adapter }) => adapter === number)
      if (this.isAwaited(number) || theirs.some(({ isStarting }) => isStarting)) continue
      for (const runner of theirs) if (!runner.task) this.letGo(runner)
      this.unused.delete(number)
      this.supplies.delete(number)
      this.own.onUnneeded(number)
    }
  }

  /**
   * One that has lived takes its program with it. If it had none, another one comes after a pause, because that could end the
   * same way. When the page could not make it and there is no other with that adapter, whoever waits for one ends, and the next
   * program makes the page try again.
   */
  lose({ lost: number, hasLived }: RunnerLost): void {
    const lost = this.runners.find((runner) => runner.number === number)
    if (!lost) return
    if (hasLived && lost.task) return this.loseProgram(lost, lost.task)
    this.runners.splice(this.runners.indexOf(lost), 1)
    if (hasLived) {
      this.supplies.get(lost.adapter)?.starts.lost(undefined)
      return this.keepSpare()
    }
    if (lost.task) this.failStart(lost.task, EAGAIN)
    if (this.waitingFor(lost.adapter)) return
    for (const ready of this.unplaced.splice(0))
      if (ready.adapter === lost.adapter) this.failStart(ready.p, EAGAIN)
      else this.unplaced.push(ready)
  }
  /**
   * Its program ends as the kernel has recorded already, or as if by SIGKILL. No signal is sent, because process number 1 is spared
   * from those: it would stay without a Worker, and its system would never end.
   *
   * The task has its end before the call that waits is woken. What its row says can still change by then: a signal is taken back
   * when its sender is lost in the middle of it, and a stop holds up the end. That call would wait again, and nobody would end it.
   */
  private loseProgram(runner: Runner, p: Task): void {
    this.conclude(p, LEAVE)
    if (runner.busy) this.woken(p.slot)
    else this.leave(runner, LEAVE)
  }
  private waitingFor(adapter: number): Runner | undefined {
    return this.runners.find((each) => !each.task && each.adapter === adapter)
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
      // `look` leaves out a program in the middle of a call. When that call ends after it, nobody looks again.
      while (this.isMoving) {
        found = true
        await undefined
      }
      this.isOwnWake = false
      this.seenWake = this.kernel.workerWake
      found = this.look() || found
    }
    const now = performance.now()
    this.workedAt = now
    if (this.unused.size > 0) this.dropUnused()
    if (this.shortUntil <= now) this.keepSpare()
    for (const { p } of Array.from(this.waiting.values()))
      if (deadlineOf(p) <= now) this.woken(p.slot)
    // One that computes makes no call in which it would hear its alarm.
    for (const runner of this.runners) if (runner.due <= now) this.hear(runner, now)
    while (this.isMoving) {
      found = true
      await undefined
    }
    // A child that has just ended, for example, woke its parent. That rings no bell, so nothing would end a sleep now.
    found = this.place() || found || this.isOwnWake || this.wokenHere.length > 0
    if (found) this.napMs = FIRST_NAP_MS
    return found
  }
  /** Microtasks bring each of these calls to its next wait or its answer. */
  private get isMoving(): boolean {
    return this.runners.some(({ moving }) => moving)
  }
  private isRung(rings: number): boolean {
    for (let i = 0; i < this.spins; i++) {
      if (Atomics.load(this.bell, Bell.Rings) !== rings) return true
      pause()
    }
    return false
  }
  /**
   * Somebody waits for a program that this Worker compiles, whoever it is from, or for something that the page sends. That
   * message can come a little after the ring that announces it. Only turns of the event loop let any of this in.
   */
  private get isLoading(): boolean {
    if (this.preparing.size > 0 || this.unplaced.some(({ adapter }) => !this.supplies.has(adapter)))
      return true
    return Array.from(this.waiting.values()).some(({ p }) => p.awaited?.work !== undefined)
  }
  private sleep(rings: number): void {
    const { bell, kernel } = this
    let limit =
      this.isLoading || this.runners.some(({ isSent }) => isSent) ? LOADING_NAP_MS : this.napMs
    this.napMs = Math.min(this.napMs * 2, LONGEST_NAP_MS)
    const now = performance.now()
    for (const { p } of this.waiting.values()) limit = Math.min(limit, deadlineOf(p) - now)
    for (const { due } of this.runners) limit = Math.min(limit, due - now)
    limit = Math.min(limit, this.shortUntil - now)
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
    runner.moving = true
    if (!runner.began && !this.begins(runner, p)) return this.refused(runner, p)
    if (this.mayGoOn(runner, p)) return this.perform(runner)
    this.holdBack(runner, p).catch((error: unknown) => this.leave(runner, error))
  }
  /** Its first word. No code of the program has run yet, so this is true. */
  private begins(runner: Runner, p: Task): boolean {
    if (runner.words[L.Import] !== Special.Begins) return false
    runner.began = true
    this.hasBegun(p.slot, runner.program!)
    return true
  }
  private refused(runner: Runner, p: Task): void {
    const { words, lane, path, adapter } = runner
    if (words[L.Import] === Special.NoMemory) return this.withoutMemory(runner, p)
    const length = Math.min(words[L.Args]!, REASON_BYTES)
    const text = new Uint8Array(lane.window).slice(WINDOW_START, WINDOW_START + length)
    const why = new TextDecoder().decode(text)
    this.own.onRefused({ program: path, adapter, why })
    // Whoever has killed it meanwhile hears that.
    if (!this.calls.gone(p)) p.over = this.notBegun(p, ENOEXEC)
    this.leave(runner, LEAVE)
  }
  /**
   * Waits for room as programs in other Workers do, and after each round the Worker of this one asks the engine again. When there is
   * still none, whoever started it hears ENOMEM. After `exec` nobody can, and the program says it itself before it ends.
   */
  private withoutMemory(runner: Runner, p: Task): void {
    if (this.calls.gone(p)) return this.leave(runner, LEAVE)
    const isFirst = isBeginning(this.kernel, p.slot)
    const waits = this.budget.room(p, runner.room, () => NO_MEMORY, !isFirst)
    if (waits === BLOCK) {
      this.tryLater(runner, p).catch((error: unknown) => this.leave(runner, error))
      return
    }
    runner.began = true
    if (!isFirst) return this.done(runner, CANNOT_START)
    p.over = notStarted(ENOMEM)
    this.leave(runner, LEAVE)
  }
  private async tryLater(runner: Runner, p: Task): Promise<void> {
    await this.wait(p)
    if (this.calls.gone(p)) return this.leave(runner, LEAVE)
    this.done(runner, TRY_AGAIN)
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
      if (index === Special.Begins) return this.done(runner, 0)
      if (index === Special.Handled) return this.handled(runner, words[L.Args]!)
      if (index === Special.Ended) return this.ended(runner)
      if (index === Special.Ahead) return this.takeAhead(runner)
      const served = runner.served[index]
      if (!served) return this.leave(runner, new Error(`call ${index}`))
      this.serve(runner, served, argumentsOf(served.shape, words, wide))
    } catch (error) {
      this.leave(runner, error)
    }
  }
  /** The call that gets these bytes comes later, and ends that. */
  private takeAhead(runner: Runner): void {
    const [at, bytes, total, isWrite] = [0, 1, 2, 3].map(
      (i) => runner.words[L.Args + i * WORDS_PER_ARGUMENT]!,
    )
    const hasRoom = runner.guest!.send(at!, bytes!, total!, WINDOW_START, isWrite === 1)
    this.reply(runner, Reply.Done, hasRoom ? 0 : ENOMEM)
  }
  /** The call that waits for the innermost handler is over. It says so in a microtask, and then the program's new call is made. */
  private dropCall(runner: Runner): void {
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
    runner.guest!.forget()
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
    runner.guest?.end()
    this.waiting.delete(p.slot)
    this.reply(runner, Reply.Gone, 0)
    this.letGo(runner)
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
      if (!runner && !this.preparing.has(p)) return
      if (runner) runner.moving = false
      const go = (): void => {
        if (runner) runner.moving = true
        p.deadline = Infinity
        this.kernel.changes.wakesUp(p.slot)
        resolve()
      }
      this.kernel.changes.fallsAsleep(p.slot, p.seen)
      this.waiting.set(p.slot, { p, runner, go })
      // It was woken before it waits. That can happen each time, so it goes on in `look`, once the others have had their turn.
      if (this.kernel.proc(p.slot, P.Wake) !== p.seen) this.isOwnWake = true
    })
  }
  private woken(slot: number): void {
    const waiter = this.waiting.get(slot)
    if (!waiter) return
    const { p, runner, go } = waiter
    if (runner && !this.mayGoOn(runner, p)) {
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
  private async dispatch(runner: Runner, p: Task, result = BLOCK): Promise<number> {
    if (runner.handling.length >= MOST_HANDLERS) {
      p.over ??= signaled(Signal.SEGV)
      throw LEAVE
    }
    this.kernel.critical(p.slot, 1)
    try {
      return await new Promise<number>((resolve, reject) => {
        runner.handling.push({ returned: resolve, jumped: () => reject(JUMPED) })
        this.reply(runner, Reply.Handle, result)
      })
    } finally {
      this.kernel.endDispatch(p.slot)
    }
  }

  // Programs

  private takeGiven(): boolean {
    const { kernel } = this
    let found = false
    for (
      let slot = kernel.changes.nextJob(false);
      slot !== NONE;
      slot = kernel.changes.nextJob(false)
    ) {
      const job = kernel.takeJob(slot)
      const p = this.adoptTask(slot)
      const [argv, environ, path] = unpack(unpackState(kernel.data(job.block, job.bytes), p))
      kernel.changes.finishJob(slot)
      p.argv = argv
      p.environ = environ
      void this.makeReady(p, new TextDecoder().decode(path))
      found = true
    }
    return found
  }
  /** Compiles the program of `p`. Which adapter that has is asked of the open file again: somebody may have written to it since. */
  private async makeReady(p: Task, path: string): Promise<void> {
    const file = this.finder.openFor(p)
    if (!file || file.adapter === NO_ADAPTER) return this.failStart(p, ENOEXEC)
    const program = this.finder.programIn(file)
    this.preparing.set(p, file.adapter)
    const errno = await this.compiledFrom(p, program, file)
    this.preparing.delete(p)
    file.forget()
    this.kernel.closeProgram(p.slot)
    if (errno !== 0) return this.failStart(p, errno)
    this.unplaced.push({ p, program: program.toRun, path, adapter: file.adapter })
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
      const { p } = ready
      const runner = this.waitingFor(ready.adapter)
      const adapter = this.supplies.get(ready.adapter)?.adapter
      if (this.calls.gone(p)) this.failStart(p, 0)
      else if (runner && adapter) this.assign(runner, ready, adapter)
      else {
        this.unplaced.push(ready)
        continue
      }
      found = true
    }
    if (found) this.keepSpare()
    return found
  }
  private assign(runner: Runner, { p, program, path }: Ready, adapter: NumberedAdapter): void {
    const wanted = program.wanted.concat(ALWAYS)
    const guest = new WindowGuest(runner.lane.window, this.aheadRoom)
    const { seat, imports } = answeredHere(wanted, this.calls, this.placement, guest)
    seat.proc = p
    this.rust.join(imports, seat, guest)
    seat.dispatch = async (result) => {
      const flags = await this.dispatch(runner, p, result)
      if (flags === (Handled.NOBODY as number)) seat.dispatch = undefined
      return flags
    }
    runner.task = p
    runner.program = program
    runner.path = path
    runner.seat = seat
    runner.guest = guest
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
      name: path,
      module: program.module!,
      outside: program.outside,
      adapter,
      argv: p.argv,
      environ: p.environ,
    }
    runner.start(start)
  }
  private askForPort({ number: runner, adapter }: Runner, p: Task): void {
    this.own.onStarting({ runner, adapter, pid: p.pid, parentPid: parentPid(this.kernel, p.home) })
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
  /** So none can come back to it either. A job that it gets is always for a program with an adapter. */
  protected override takesBack(): boolean {
    return false
  }
  forkCall(): never {
    return this.enter()
  }
  protected started(): never {
    return this.enter()
  }
  protected compileFor(): never {
    return this.enter()
  }
  protected bringFor(): never {
    return this.enter()
  }
  protected goOnSaved(): never {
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
