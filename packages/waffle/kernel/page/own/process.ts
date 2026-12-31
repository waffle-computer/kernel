/**
 * The page as a process of its own kernel. It has one row in the tables, without a program. Its pipes and the programs that it
 * starts belong to that row, and it learns of both by the row's wake word. All that the page's groups do with processes goes
 * through here.
 */
import { packStart, type StartRequest } from "../../worker/start-request.ts"
import {
  BrokenTable,
  type PageInRust,
  type PipePair,
  type ProcessInRust,
  unlessTold,
} from "../../core.ts"
import { Errno, P, PROC_BASE, USER, WOULD_BLOCK } from "../../tables/layout.ts"
import type { TableOwner } from "../../core/host/table-owner.ts"
import type { UnderLock } from "../../tables/lock.ts"
import { KernelError } from "../../tables/kernel-error.ts"
import { LOCK_LIMIT_MS } from "./lock-limit.ts"
import type { Notices } from "./notices.ts"
import type { PageTerminals } from "./terminals.ts"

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

export class PageProcess {
  private readonly kernel: TableOwner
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
    private readonly core: PageInRust,
    private readonly rust: ProcessInRust,
    private readonly notices: Notices,
    private readonly ending: AbortSignal,
  ) {
    const { kernel } = core
    this.kernel = kernel
    this.words = kernel.words
    this.wakeAt = PROC_BASE + rust.slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.look())
  }

  static async open(
    core: PageInRust,
    notices: Notices,
    { signal, ending }: ProcessLife,
  ): Promise<PageProcess> {
    const rust = await core.kernel.whenFree(
      () => core.openProcess(),
      undefined,
      () => signal.aborted,
    )
    if (rust === undefined) throw isOver()
    if (typeof rust === "number") throw new KernelError(-rust, "no room for the page's process")
    const process = new PageProcess(core, rust, notices, ending)
    const stop = (): void => void process.stop().catch(unlessTold)
    signal.addEventListener("abort", stop)
    try {
      await process.settleIn()
      return process
    } catch (error) {
      await process.stop()
      throw error
    } finally {
      signal.removeEventListener("abort", stop)
    }
  }
  /** Programs find the root directory at the first descriptor after the usual three. */
  private async settleIn(): Promise<void> {
    must(await this.call(() => this.rust.settleIn()), "/")
  }
  /** Its row may belong to another process from then on. */
  async stop(): Promise<void> {
    if (this.isStopped) return
    this.isStopped = true
    this.leave()
    this.goOn()
    const { kernel, rust } = this
    const broken = kernel.broken.found()
    this.giveUp(broken ?? isOver())
    if (broken) return
    // When somebody keeps the lock, the system ends without this too.
    await kernel.whenFree(() => rust.end(), LOCK_LIMIT_MS)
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
    const { programs, ending, rust } = this
    const starting = rust.starting(requestFor(plan), first)
    const child = new Child()
    const begin = (): Program | undefined => {
      if (signal.aborted || ending.aborted) return undefined
      mustGoOn()
      const pid = starting.begin()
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
      if (starting.isHalfDone) await this.unlessOver(() => starting.giveUp())
    }
  }
  /** A new program has got this number, so nobody is left of the one that had it. The page may not have looked since. */
  private replace(pid: number): void {
    const gone = this.remaining.get(pid)
    this.remaining.delete(pid)
    gone?.left.resolve()
  }
  private program(pid: number, child: Child): Program {
    const { rust } = this
    return {
      pid,
      over: child.over.promise,
      left: child.left.promise,
      signal: (number) => this.tell(pid, child, () => rust.signalGroup(pid, number)),
      endTree: (number) => this.tell(pid, child, () => rust.endApp(pid, number)),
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
      rust.endPrograms()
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
    const pairs = await this.call(() => this.rust.makePipes(count, deferred))
    if (typeof pairs === "number") throw new KernelError(-pairs, "no pipe")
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
    const taken = await this.until(() => {
      const isLast = isEnough()
      const next = this.rust.read(fd, most)
      return isLast && next === WOULD_BLOCK ? 0 : next
    })
    this.hasSpoken()
    if (typeof taken !== "number") return taken
    must(taken, "read")
    return undefined
  }
  /** What programs print on a terminal comes another way. */
  hasSpoken(): void {
    this.speaking.resolve()
  }
  /** How many of these bytes found room. A negative errno when nobody reads any more. */
  give(fd: number, bytes: Uint8Array): Promise<number> {
    return this.until(() => this.rust.write(fd, bytes))
  }
  /**
   * Settled once nobody can read from a pipe that the page writes to, or at the next wake when `isEnough`. It may wait while
   * the pipe is written to and closed. After the close its number can belong to another pipe, so it has to be enough before.
   */
  async unread(fd: number, isEnough: () => boolean): Promise<void> {
    await this.until(() => (isEnough() ? 0 : this.readersGone(fd, false)))
  }
  /** The first request for input, or false when the pipe closes unused. */
  async whenReading(fd: number, closed: () => boolean): Promise<boolean> {
    // Check again on every retry. After close the descriptor may belong to another command.
    const answer = await this.until(() => !closed() && this.rust.inputWanted(fd))
    return answer === true
  }

  /** The same as a question. */
  async isUnread(fd: number): Promise<boolean> {
    return (await this.call(() => this.readersGone(fd, true))) !== 0
  }
  /** 0 when there are some. Without `now` it waits instead. */
  private readersGone(fd: number, now: boolean): number {
    return this.rust.readersGone(fd, now)
  }
  async close(fd: number): Promise<void> {
    await this.call(() => this.rust.close(fd))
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
    const { core, notices, rust } = this
    const { PageTerminals } = await import("./terminals.ts")
    return new PageTerminals({
      core,
      slot: rust.slot,
      notices,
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
      if (error instanceof KernelError) return this.giveUp(error)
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
    if (!this.rust.collect(ended)) return false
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
    return this.rust.appCount(app)
  }
}

const isOver = (): KernelError => new KernelError(Errno.SRCH, "the page's process is over")
const isKept = (): KernelError => new KernelError(Errno.AGAIN, "somebody keeps the lock")
const requestFor = (plan: StartPlan): Uint8Array => packStart({ ...plan, uid: USER, gid: USER })
/** A result that isn't an errno. */
function must(result: number, what: string): number {
  if (result < 0) throw new KernelError(-result, what)
  return result
}
