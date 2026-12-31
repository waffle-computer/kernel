/**
 * The page as a process of its own kernel. It has one row in the tables, without a program. Its pipes and the programs that it
 * starts belong to that row, and it learns of both by the row's wake word. All that the page's groups do with processes goes
 * through here. The page chooses the core once, when it creates the process.
 */
import { packStart, type StartRequest } from "../../worker/start-request.ts"
import {
  BrokenTable,
  appCount,
  CombinedCalls,
  endApp,
  type PageInRust,
  type PipePair,
  type ProcessInRust,
  startLocked,
  unlessTold,
} from "../../core.ts"
import {
  Access,
  Errno,
  F,
  FD_PREOPEN,
  I,
  MAX_SIGNAL,
  NONE,
  P,
  PIPE_BASE,
  PROC_BASE,
  USER,
  WOULD_BLOCK,
} from "../../tables/layout.ts"
import type { PageOwner } from "../../core/page-in-rust.ts"
import { inTypeScript } from "./page-in-typescript.ts"
import type { Lifecycle } from "../../worker/task/spawn.ts"
import { ROOT_INO } from "../../tables/files.ts"
import type { UnderLock } from "../../tables/lock.ts"
import { WaitFor } from "../../tables/process.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { PageFiles } from "../page-files.ts"
import { KernelError } from "../../tables/kernel-error.ts"
import { LOCK_LIMIT_MS } from "./lock-limit.ts"
import type { Notices } from "./notices.ts"
import type { PageTerminals } from "./terminals.ts"

/** Input, output and errors. The root directory comes after them. */
const STANDARD = 3

export type StartPlan = Omit<StartRequest, "uid" | "gid">
/** A process for a program, and all that it starts in turn. When the runtime ends first, its promises reject. */
export interface Program {
  readonly pid: number
  /** Its status word, see `exitOf`. */
  readonly over: Promise<number>
  /** Settled when nobody of its tree is left. */
  readonly left: Promise<unknown>
  /** For its process group, as a terminal does it. Nothing happens when that has ended. */
  signal(signal: number): Promise<void>
  /** For everybody in its tree. */
  endTree(signal: number): Promise<void>
}

export interface ProcessLife {
  /** Aborted when nobody waits for the page's process any more before it is there. */
  readonly signal: AbortSignal
  /** Aborted when the end of the runtime begins. No program starts from then on. */
  readonly ending: AbortSignal
}

/** What the page still has to hear of a program. */
class Child {
  readonly over = Promise.withResolvers<number>()
  readonly left = Promise.withResolvers<void>()
  constructor() {
    // Not everybody waits for the end.
    this.over.promise.catch(() => {})
    this.left.promise.catch(() => {})
  }
  giveUp(error: Error): void {
    this.over.reject(error)
    this.left.reject(error)
  }
}

/** The page runs no program, so nothing asks for these. */
const NO_PROGRAM: Lifecycle = {
  exec: () => -Errno.NOSYS,
  spawn: () => -Errno.NOSYS,
  leaveSpawn: () => {},
  forkReserve: () => -Errno.NOSYS,
  willFork: () => {},
  spawnThread: () => -Errno.NOSYS,
  cpuTime: () => 0,
  tick: () => 0,
  meteredCalls: 0,
}

export class PageProcess {
  private readonly words: Int32Array
  private readonly wakeAt: number
  private readonly leave: () => void
  private waiting: (() => void)[] = []
  /** How often `goOn` was called. */
  private wakes = 0
  /** By their numbers. The first process of each has not ended. */
  private readonly programs = new Map<number, Child>()
  /** Their first process has ended, and others of the tree have not. */
  private readonly remaining = new Map<number, Child>()
  private readonly ended = new Int32Array(2)
  private isCollecting = false
  /** Something has changed since the last look for programs that are over. */
  private mustCollect = false
  private isStopped = false
  private loading: Promise<PageTerminals> | undefined
  private readonly speaking = Promise.withResolvers<void>()
  /** Settled when a program has first said something or has ended. All that it needed until then is there. */
  readonly spoken = this.speaking.promise

  private constructor(
    private readonly kernel: PageOwner,
    private readonly files: PageFiles,
    private readonly slot: number,
    private readonly rust: ProcessInRust | undefined,
    private readonly notices: Notices,
    private readonly ending: AbortSignal,
    private readonly core: PageInRust | undefined,
  ) {
    this.words = kernel.words
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.look())
  }

  static async open(
    kernel: PageOwner,
    files: PageFiles,
    image: SystemImage,
    notices: Notices,
    { signal, ending }: ProcessLife,
    /** Nothing in a system whose core is in TypeScript. */
    core?: PageInRust,
  ): Promise<PageProcess> {
    const made = await kernel.whenFree(
      () =>
        core ? core.openProcess() : inTypeScript(kernel).createHost(kernel.worker, USER, USER),
      undefined,
      () => signal.aborted,
    )
    if (made === undefined) throw isOver()
    const slot = typeof made === "number" ? made : made.slot
    const rust = typeof made === "number" ? undefined : made
    if (slot < 0) throw new KernelError(-slot, "no room for the page's process")
    const process = new PageProcess(kernel, files, slot, rust, notices, ending, core)
    const stop = (): void => void process.stop().catch(unlessTold)
    signal.addEventListener("abort", stop)
    try {
      await process.settleIn(image)
      return process
    } catch (error) {
      if (rust) await process.stop()
      throw error
    } finally {
      signal.removeEventListener("abort", stop)
    }
  }
  /** Programs find the root directory at the first descriptor after the usual three. */
  private async settleIn(image: SystemImage): Promise<void> {
    const { rust } = this
    if (rust) return void must(await this.call(() => rust.settleIn()), "/")
    if (this.files.inRust) throw new Error("the Rust page needs its own process")
    const calls = new CombinedCalls(inTypeScript(this.kernel), this.files, image, NO_PROGRAM)
    const act = (work: () => number): Promise<number> =>
      this.files.patient(() => {
        if (this.isStopped) throw isOver()
        calls.actFor(this.slot)
        return work()
      })
    const open = (path: string, flags = 0): Promise<number> =>
      act(() =>
        calls.openIn({ home: this.slot }, ROOT_INO, path, true, 0, Access.Read, 0, 0, flags),
      )
    must(await act(() => calls.enter(this.slot, ROOT_INO, "/")), "/")
    for (let fd = 0; fd < STANDARD; fd++) must(await open("/"), "/")
    must(await open("/", FD_PREOPEN), "/")
    for (let fd = 0; fd < STANDARD; fd++) await this.close(fd)
  }
  /** Its row may belong to another process from then on. */
  async stop(): Promise<void> {
    if (this.isStopped) return
    this.isStopped = true
    this.leave()
    this.goOn()
    const { kernel, slot, rust } = this
    const broken = kernel.broken.found()
    this.giveUp(broken ?? isOver())
    if (broken) return
    // When somebody keeps the lock, the system ends without this too.
    await kernel.whenFree(() => (rust ? rust.end() : kernel.end(slot, 0)), LOCK_LIMIT_MS)
  }
  private giveUp(error: Error): void {
    for (const children of [this.programs, this.remaining]) {
      for (const child of children.values()) child.giveUp(error)
      children.clear()
    }
  }

  // Programs

  /** Nothing when `signal` was aborted before, or when the runtime ends. What the program itself lacks is in its status, see `exitOf`. */
  async start(
    plan: StartPlan,
    signal: AbortSignal,
    /** Throws when what the program would get is gone. Asked in the same step that starts it. */
    mustGoOn = (): void => {},
    /** Publish the leader as soon as its row exists, before disposal can win the race with the start promise. */
    onStarted?: (program: Program) => void,
  ): Promise<Program | undefined> {
    return this.begin(plan, signal, mustGoOn, false, onStarted)
  }
  /** The same for process number 1. There is one in the life of a system. */
  async startFirst(plan: StartPlan, mustGoOn: () => void): Promise<Program | undefined> {
    return this.begin(plan, this.ending, mustGoOn, true)
  }
  private async begin(
    plan: StartPlan,
    signal: AbortSignal,
    mustGoOn: () => void,
    first: boolean,
    onStarted?: (program: Program) => void,
  ): Promise<Program | undefined> {
    const { kernel, programs, ending, slot, rust } = this
    const request = requestFor(plan)
    const starting = rust?.starting(request, first)
    const start = first && !rust ? (await import("./first.ts")).startFirst : startLocked
    const child = new Child()
    const begin = (): Program | undefined => {
      if (signal.aborted || ending.aborted) return undefined
      mustGoOn()
      const pid = starting ? starting.begin() : startInTypeScript(kernel, slot, request, start)
      if (must(pid, plan.path) === 0) return undefined
      this.replace(pid)
      programs.set(pid, child)
      const program = this.program(pid, child)
      onStarted?.(program)
      return program
    }
    try {
      return await this.call(begin)
    } finally {
      if (starting?.isHalfDone) await this.unlessOver(() => starting.giveUp())
    }
  }
  /** A new program has got this number, so nobody is left of the one that had it. The page may not have looked since. */
  private replace(pid: number): void {
    const gone = this.remaining.get(pid)
    this.remaining.delete(pid)
    gone?.left.resolve()
  }
  private program(pid: number, child: Child): Program {
    const { kernel, rust } = this
    return {
      pid,
      over: child.over.promise,
      left: child.left.promise,
      signal: (number) =>
        this.tell(pid, child, () => {
          if (rust) return rust.signalGroup(pid, number)
          // The TypeScript core shifts the bit without checking the signal number.
          if (number > MAX_SIGNAL) return -Errno.INVAL
          return inTypeScript(kernel).killGroup(pid, number)
        }),
      endTree: (number) =>
        this.tell(pid, child, () =>
          rust ? rust.endApp(pid, number) : endApp(inTypeScript(kernel), pid, number),
        ),
    }
  }
  /** Its number may belong to another process when nobody of its tree is left, also before the page has heard of that. */
  private tell(pid: number, child: Child, work: UnderLock<number>): Promise<void> {
    return this.unlessOver(() => {
      if (this.programs.get(pid) !== child && this.remaining.get(pid) !== child) return
      if (this.countOf(pid) === 0) return
      const result = work()
      // The group can be gone before the page collects its last process.
      if (result !== -Errno.SRCH) must(result, "signal")
    })
  }
  /** Kills all programs of the system, whoever started them. */
  async endPrograms(): Promise<void> {
    const { kernel, rust } = this
    const broken = kernel.broken.found()
    if (broken) return this.forgetPrograms(broken)
    const isDone = await kernel.whenFree(() => {
      if (rust) rust.endPrograms()
      else kernel.endEverybody()
      return true
    }, LOCK_LIMIT_MS)
    if (!isDone) throw isKept()
  }
  /** They have ended with their Workers, and no table says how. Whoever waits for one, or for a pipe, hears why. */
  private forgetPrograms(why: Error): void {
    this.giveUp(why)
    this.goOn()
  }

  // Pipes

  /** So many pipes, all or none. For deferred input the first pair carries stdin. */
  async pipes(count: number, deferred = false): Promise<readonly PipePair[]> {
    const { kernel, slot, rust } = this
    const pairs = await this.call(() =>
      rust ? rust.makePipes(count, deferred) : inTypeScript(kernel).pipes(slot, count),
    )
    if (typeof pairs === "number") throw new KernelError(-pairs, "no pipe")
    if (!rust && deferred && pairs[0]) await this.deferInput(pairs[0][0])
    return pairs
  }
  /**
   * The next bytes of a pipe, at most `most`. Nothing when nobody can write to it any more, or when it is empty and that is
   * enough. Whoever changes its mind about that calls `goOn`.
   */
  async take(
    fd: number,
    most: number,
    isEnough = (): boolean => false,
  ): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const { kernel, rust } = this
    const taken = await this.until(() => {
      const isLast = isEnough()
      const next = rust
        ? rust.read(fd, most)
        : inTypeScript(kernel).update(() => this.takeHere(fd, most))
      return isLast && next === WOULD_BLOCK ? 0 : next
    })
    this.hasSpoken()
    if (typeof taken !== "number") return taken
    must(taken, "read")
    return undefined
  }
  private takeHere(fd: number, most: number): Uint8Array<ArrayBuffer> | number {
    const kernel = inTypeScript(this.kernel)
    const pipe = this.pipeOf(fd)
    if (pipe === NONE) return -Errno.BADF
    const bytes = new Uint8Array(Math.min(most, kernel.held(pipe)))
    const count = kernel.fromPipe(this.slot, pipe, false, bytes)
    return count > 0 ? bytes : count
  }
  /** What programs print on a terminal comes another way. */
  hasSpoken(): void {
    this.speaking.resolve()
  }
  /** How many of these bytes found room. A negative errno when nobody reads any more. */
  give(fd: number, bytes: Uint8Array): Promise<number> {
    const { kernel, rust } = this
    return this.until(() =>
      rust ? rust.write(fd, bytes) : inTypeScript(kernel).update(() => this.giveHere(fd, bytes)),
    )
  }
  private giveHere(fd: number, bytes: Uint8Array): number {
    const pipe = this.pipeOf(fd)
    return pipe === NONE
      ? -Errno.BADF
      : inTypeScript(this.kernel).intoPipe(this.slot, pipe, false, bytes)
  }
  /**
   * Settled once nobody can read from a pipe that the page writes to, or at the next wake when `isEnough`. It may wait while
   * the pipe is written to and closed. After the close its number can belong to another pipe, so it has to be enough before.
   */
  async unread(fd: number, isEnough: () => boolean): Promise<void> {
    await this.until(() => (isEnough() ? 0 : this.readersGone(fd, false)))
  }
  /** Arm the source before the program gets its end, so even its first poll can open it. */
  private async deferInput(fd: number): Promise<void> {
    const kernel = inTypeScript(this.kernel)
    await this.call(() =>
      kernel.update(() => {
        const pipe = this.pipeOf(fd)
        if (pipe === NONE) throw new KernelError(Errno.BADF, "no input pipe")
        kernel.set(PIPE_BASE + pipe * I.WORDS + I.Source, this.slot + 1)
      }),
    )
  }
  /** The first request for input, or false when the pipe closes unused. */
  async whenReading(fd: number, closed: () => boolean): Promise<boolean> {
    const { kernel, rust } = this
    const answer = await this.until(() => {
      // Check again on every retry. After close the descriptor may belong to another command.
      if (closed()) return false
      return rust ? rust.inputWanted(fd) : inTypeScript(kernel).update(() => this.inputWanted(fd))
    })
    return answer === true
  }

  private inputWanted(fd: number): boolean | number {
    const pipe = this.pipeOf(fd)
    if (pipe === NONE) return false
    const row = PIPE_BASE + pipe * I.WORDS
    if (this.words[row + I.Readers] === 0) return false
    return this.words[row + I.Source] === 0 ? true : WOULD_BLOCK
  }
  /** The same as a question. */
  async isUnread(fd: number): Promise<boolean> {
    return (await this.call(() => this.readersGone(fd, true))) !== 0
  }
  /** 0 when there are some. Without `now` it waits instead. */
  private readersGone(fd: number, now: boolean): number {
    if (this.rust) return this.rust.readersGone(fd, now)
    return inTypeScript(this.kernel).poll(this.slot, [{ fd, want: 0, revents: 0 }], now)
  }
  async close(fd: number): Promise<void> {
    const { kernel, rust, slot } = this
    await this.call(() => (rust ? rust.close(fd) : kernel.close(slot, fd)))
  }
  private pipeOf(fd: number): number {
    const file = this.kernel.file(this.slot, fd)
    return file < 0 ? NONE : this.kernel.fileWord(file, F.Target)
  }

  // Terminals

  /** What makes and holds them. A page that has none never loads it. */
  terminals(): Promise<PageTerminals> {
    this.loading ??= this.loadTerminals()
    // Whoever comes after a failure tries again.
    this.loading.catch(() => (this.loading = undefined))
    return this.loading
  }
  private async loadTerminals(): Promise<PageTerminals> {
    const { core, kernel, slot, notices } = this
    const { PageTerminals } = await import("./terminals.ts")
    return new PageTerminals({
      kernel,
      slot,
      notices,
      core,
      call: (work, limitMs) => this.call(work, limitMs),
    })
  }

  // Waiting. The page may not sleep, so it waits for the lock and for everything else in its own way.

  /**
   * `work` makes one call that takes the lock by itself, and with the lock taken it is made again. Whoever still waits for the lock
   * at the end goes on then, and gets an error. After `limitMs` everybody does.
   */
  private async call<T>(work: UnderLock<T>, limitMs?: number): Promise<T> {
    const done = await this.kernel.whenFree(this.unlessStopped(work), limitMs, this.isPointless)
    if (!done) throw this.isStopped ? isOver() : isKept()
    return done.answer
  }
  /** A call that nobody needs any more when the runtime has ended. */
  private async unlessOver(work: UnderLock<void>): Promise<void> {
    await this.kernel.whenFree(this.unlessStopped(work), undefined, this.isPointless)
  }
  /** Nothing once the page's process is over. */
  private unlessStopped<T>(work: UnderLock<T>): () => { readonly answer: T } | undefined {
    return () => (this.isStopped ? undefined : { answer: work() })
  }
  /** A Worker may keep the lock for good, so whoever waits for it asks that too. */
  private readonly isPointless = (): boolean => this.isStopped
  /** The same for a call that may have to wait. */
  private async until<T>(work: UnderLock<T | number>): Promise<T | number> {
    for (;;) {
      const seen = Atomics.load(this.words, this.wakeAt)
      const { wakes } = this
      this.kernel.broken.mustBeWhole()
      const result = await this.call(work)
      if (result !== WOULD_BLOCK) return result
      // `goOn` wakes those who wait already, and may have been called since the look.
      if (this.wakes === wakes && Atomics.load(this.words, this.wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  /** All calls that wait look again. */
  goOn(): void {
    this.wakes++
    for (const go of this.waiting.splice(0)) go()
  }
  private look(): void {
    this.goOn()
    if (this.programs.size + this.remaining.size === 0) return
    this.mustCollect = true
    if (this.isCollecting) return
    this.collect().catch((error: unknown) => {
      // The end came while it waited for the lock.
      if (this.isStopped) return
      if (error instanceof BrokenTable) return this.forgetPrograms(error)
      if (this.rust && error instanceof KernelError) return this.giveUp(error)
      throw error
    })
  }
  /** Takes the programs that are over out of the tables, and looks whose tree is gone. */
  private async collect(): Promise<void> {
    this.isCollecting = true
    try {
      while (this.mustCollect && !this.isStopped) {
        this.mustCollect = false
        while (await this.collectOne());
        for (const [app, child] of this.remaining) await this.askWhoIsLeft(app, child)
      }
    } finally {
      this.isCollecting = false
    }
  }
  private async collectOne(): Promise<boolean> {
    return !this.isStopped && (await this.call(() => this.collectHere()))
  }
  /** The number may be free as soon as the core has answered, so no other step comes before the page has noted it. */
  private collectHere(): boolean {
    const { ended, programs, remaining } = this
    if (!this.collectStatus()) return false
    const [pid, status] = ended as unknown as readonly [number, number]
    const child = programs.get(pid)
    programs.delete(pid)
    this.notices.sooner()
    if (!child) return true
    this.hasSpoken()
    remaining.set(pid, child)
    child.over.resolve(status)
    return true
  }
  private collectStatus(): boolean {
    const { kernel, slot, ended, rust } = this
    if (rust) return rust.collect(ended)
    return inTypeScript(kernel).wait(slot, WaitFor.Any, 0, true, ended) === 0 && ended[0] !== 0
  }
  private async askWhoIsLeft(app: number, child: Child): Promise<void> {
    if (this.isStopped) return
    await this.call(() => {
      // While it waited for the lock, another program may have got the number.
      if (this.remaining.get(app) !== child || this.countOf(app) > 0) return
      this.remaining.delete(app)
      child.left.resolve()
    })
  }
  /** How many of an app have not ended. */
  private countOf(app: number): number {
    const { kernel, rust } = this
    return rust ? rust.appCount(app) : appCount(inTypeScript(kernel), app)
  }
}

function startInTypeScript(
  owner: PageOwner,
  slot: number,
  request: Uint8Array,
  start: typeof startLocked,
): number {
  const kernel = inTypeScript(owner)
  return kernel.update(() => start(kernel, slot, request))
}

const isOver = (): KernelError => new KernelError(Errno.SRCH, "the page's process is over")
const isKept = (): KernelError => new KernelError(Errno.AGAIN, "somebody keeps the lock")
const requestFor = (plan: StartPlan): Uint8Array => packStart({ ...plan, uid: USER, gid: USER })
/** A result that isn't an errno. */
function must(result: number, what: string): number {
  if (result < 0) throw new KernelError(-result, what)
  return result
}
