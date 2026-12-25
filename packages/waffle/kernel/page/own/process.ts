/**
 * The page as a process of its own kernel. It has one row in the tables, without a program. Its pipes and the programs that it
 * starts belong to that row, and it learns of both by the row's wake word. All that the page's groups do with processes goes
 * through here. Rust makes most of it, see `Kernel.core` and `PipesInRust`: numbers and bytes go in and out, no functions.
 */
import { packStart, type StartRequest } from "../../worker/start-request.ts"
import {
  Access,
  appCount,
  CombinedCalls,
  endApp,
  Errno,
  F,
  FD_PREOPEN,
  type Kernel,
  type Lifecycle,
  NONE,
  P,
  type PageCore,
  type PipePair,
  PipesInRust,
  PROC_BASE,
  ROOT_INO,
  Starting,
  type UnderLock,
  USER,
  WaitFor,
  WOULD_BLOCK,
} from "../../core.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { PageFiles } from "../page-files.ts"
import { KernelError } from "./kernel-error.ts"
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
  forkReserve: () => -Errno.NOSYS,
  willFork: () => {},
  spawnThread: () => -Errno.NOSYS,
  cpuTime: () => 0,
  tick: () => 0,
  meteredCalls: 0,
}

export class PageProcess {
  private readonly calls: CombinedCalls
  private readonly pipesInRust: PipesInRust | undefined
  private readonly words: Int32Array
  private readonly wakeAt: number
  private readonly leave: () => void
  private waiting: (() => void)[] = []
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

  private constructor(
    private readonly kernel: Kernel,
    private readonly files: PageFiles,
    image: SystemImage,
    private readonly slot: number,
    private readonly notices: Notices,
    private readonly ending: AbortSignal,
    core: PageCore | undefined,
  ) {
    this.calls = new CombinedCalls(kernel, files, image, NO_PROGRAM)
    this.pipesInRust = core && new PipesInRust(core, slot)
    this.words = kernel.words
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.look())
  }

  static async open(
    kernel: Kernel,
    files: PageFiles,
    image: SystemImage,
    notices: Notices,
    { signal, ending }: ProcessLife,
    /** Nothing in a system whose core is in TypeScript. */
    core?: PageCore,
  ): Promise<PageProcess> {
    const slot = await kernel.whenFree(
      () => kernel.createHost(kernel.worker, USER, USER),
      undefined,
      () => signal.aborted,
    )
    if (slot === undefined) throw isOver()
    if (slot < 0) throw new KernelError(-slot, "no room for the page's process")
    const process = new PageProcess(kernel, files, image, slot, notices, ending, core)
    const stop = (): void => void process.stop()
    signal.addEventListener("abort", stop)
    try {
      await process.settleIn()
      return process
    } finally {
      signal.removeEventListener("abort", stop)
    }
  }
  /** Programs find the root directory at the first descriptor after the usual three. */
  private async settleIn(): Promise<void> {
    const open = (path: string, flags = 0): Promise<number> =>
      this.act(this.slot, () =>
        this.calls.openIn({ home: this.slot }, ROOT_INO, path, true, 0, Access.Read, 0, 0, flags),
      )
    must(await this.act(this.slot, () => this.calls.enter(this.slot, ROOT_INO, "/")), "/")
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
    for (const children of [this.programs, this.remaining]) {
      for (const child of children.values()) child.giveUp(isOver())
      children.clear()
    }
    const { kernel, slot } = this
    // When somebody keeps the lock, the system ends without this too.
    await kernel.whenFree(() => kernel.end(slot, 0), LOCK_LIMIT_MS)
  }

  // Programs

  /** Nothing when `signal` was aborted before, or when the runtime ends. What the program itself lacks is in its status, see `exitOf`. */
  async start(
    plan: StartPlan,
    signal: AbortSignal,
    /** Throws when what the program would get is gone. Asked in the same step that starts it. */
    mustGoOn = (): void => {},
  ): Promise<Program | undefined> {
    const starting = new Starting(this.kernel, this.slot, requestFor(plan))
    const child = new Child()
    try {
      const enter = this.entering(child, signal, mustGoOn, () => starting.begin())
      return this.programOf(await this.call(enter), plan, child)
    } finally {
      if (starting.isHalfDone) await this.unlessOver(() => starting.giveUp())
    }
  }
  /** The same for process number 1. There is one in the life of a system. */
  async startFirst(plan: StartPlan, mustGoOn: () => void): Promise<Program | undefined> {
    const { startFirst, forgetFirst } = await import("./first.ts")
    const { kernel, slot, ending } = this
    const request = requestFor(plan)
    const child = new Child()
    const enter = this.entering(child, ending, mustGoOn, () => startFirst(kernel, slot, request))
    try {
      // The lock is taken all the time, so nobody else gets the number.
      return this.programOf(await this.change(enter), plan, child)
    } catch (error) {
      const forget = this.unlessStopped(() => forgetFirst(kernel))
      if (!(error instanceof KernelError && error.errno === Errno.EXIST))
        await kernel.whenTaken(forget, undefined, this.isPointless)
      throw error
    }
  }
  /** One step that starts a program. It answers 0 when nobody wants it any more. */
  private entering(
    child: Child,
    signal: AbortSignal,
    mustGoOn: () => void,
    enter: () => number,
  ): () => number {
    const { programs, ending } = this
    return () => {
      if (signal.aborted || ending.aborted) return 0
      mustGoOn()
      const pid = enter()
      if (pid > 0) programs.set(pid, child)
      return pid
    }
  }
  private programOf(pid: number, { path }: StartPlan, child: Child): Program | undefined {
    const { kernel } = this
    if (must(pid, path) === 0) return undefined
    return {
      pid,
      over: child.over.promise,
      left: child.left.promise,
      signal: (number) => this.tell(pid, () => kernel.killGroup(pid, number)),
      endTree: (number) => this.tell(pid, () => endApp(kernel, pid, number)),
    }
  }
  /** Its number may belong to another program when nobody of its tree is left. */
  private tell(pid: number, work: UnderLock<unknown>): Promise<void> {
    const isThere = (): boolean => this.programs.has(pid) || this.remaining.has(pid)
    return this.unlessOver(() => (isThere() ? work() : undefined))
  }
  /** Kills all programs of the system, whoever started them. */
  async endPrograms(): Promise<void> {
    const { kernel } = this
    const isDone = await kernel.whenFree(() => (kernel.endEverybody(), true), LOCK_LIMIT_MS)
    if (!isDone) throw isKept()
  }

  // Pipes

  /** So many pipes, all or none. */
  async pipes(count: number): Promise<readonly PipePair[]> {
    const { kernel, slot } = this
    const pairs = await this.call(() => kernel.pipes(slot, count))
    if (typeof pairs === "number") throw new KernelError(-pairs, "no pipe")
    return pairs
  }
  /** The next bytes of a pipe, at most `most`. Nothing when nobody can write to it any more. */
  async take(fd: number, most: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const { kernel, pipesInRust } = this
    const taken = await this.until(
      () => pipesInRust?.read(fd, most) ?? kernel.update(() => this.takeHere(fd, most)),
    )
    if (typeof taken !== "number") return taken
    must(taken, "read")
    return undefined
  }
  private takeHere(fd: number, most: number): Uint8Array<ArrayBuffer> | number {
    const { kernel, slot } = this
    const pipe = this.pipeOf(fd)
    if (pipe === NONE) return -Errno.BADF
    const bytes = new Uint8Array(Math.min(most, kernel.held(pipe)))
    const count = kernel.fromPipe(slot, pipe, false, bytes)
    return count > 0 ? bytes : count
  }
  /** How many of these bytes found room. A negative errno when nobody reads any more. */
  give(fd: number, bytes: Uint8Array): Promise<number> {
    const { kernel, pipesInRust } = this
    return this.until(
      () => pipesInRust?.write(fd, bytes) ?? kernel.update(() => this.giveHere(fd, bytes)),
    )
  }
  private giveHere(fd: number, bytes: Uint8Array): number {
    const pipe = this.pipeOf(fd)
    return pipe === NONE ? -Errno.BADF : this.kernel.intoPipe(this.slot, pipe, false, bytes)
  }
  /**
   * Settled once nobody can read from a pipe that the page writes to, or at the next wake when `isEnough`. It may wait while
   * the pipe is written to and closed. After the close its number can belong to another pipe, so it has to be enough before.
   */
  async unread(fd: number, isEnough: () => boolean): Promise<void> {
    await this.until(() => (isEnough() ? 0 : this.readersGone(fd, false)))
  }
  /** The same as a question. */
  async isUnread(fd: number): Promise<boolean> {
    return (await this.call(() => this.readersGone(fd, true))) !== 0
  }
  /** 0 when there are some. Without `now` it waits instead. */
  private readersGone(fd: number, now: boolean): number {
    return this.kernel.poll(this.slot, [{ fd, want: 0, revents: 0 }], now)
  }
  async close(fd: number): Promise<void> {
    await this.call(() => this.kernel.close(this.slot, fd))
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
    const { kernel, slot, notices } = this
    const { PageTerminals } = await import("./terminals.ts")
    return new PageTerminals({
      kernel,
      slot,
      notices,
      change: (work, limitMs) => this.change(work, limitMs),
    })
  }

  // Waiting. The page may not sleep, so it waits for the lock and for everything else in its own way.

  /**
   * `work` makes one call that takes the lock by itself, and with the lock taken it is made again. Whoever still waits for the lock
   * at the end goes on then, and gets an error.
   */
  private async call<T>(work: UnderLock<T>): Promise<T> {
    const done = await this.kernel.whenFree(this.unlessStopped(work), undefined, this.isPointless)
    if (!done) throw isOver()
    return done.answer
  }
  /**
   * The same for work that has the lock from its first look to its last change. TypeScript does all of that. After `limitMs` it
   * throws too.
   */
  private async change<T>(work: UnderLock<T>, limitMs?: number): Promise<T> {
    const done = await this.kernel.whenTaken(this.unlessStopped(work), limitMs, this.isPointless)
    if (!done) throw this.isStopped ? isOver() : isKept()
    return done.answer
  }
  /** A call that nobody needs any more when the runtime has ended. */
  private async unlessOver(work: UnderLock<unknown>): Promise<void> {
    await this.kernel.whenFree(this.unlessStopped(work), undefined, this.isPointless)
  }
  /** Nothing once the page's process is over. */
  private unlessStopped<T>(work: UnderLock<T>): () => { readonly answer: T } | undefined {
    return () => (this.isStopped ? undefined : { answer: work() })
  }
  /** A Worker may keep the lock for good, so whoever waits for it asks that too. */
  private readonly isPointless = (): boolean => this.isStopped
  /** The same with the files, for the process in `slot`. */
  private act(slot: number, work: () => number): Promise<number> {
    return this.files.patient(() => {
      if (this.isStopped) throw isOver()
      this.calls.actFor(slot)
      return work()
    })
  }
  /** The same for a call that may have to wait. */
  private async until<T>(work: UnderLock<T | number>): Promise<T | number> {
    for (;;) {
      const seen = Atomics.load(this.words, this.wakeAt)
      const result = await this.call(work)
      if (result !== WOULD_BLOCK) return result
      // The end wakes those who wait already, and may have come since the look.
      if (!this.isStopped && Atomics.load(this.words, this.wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  private goOn(): void {
    for (const go of this.waiting.splice(0)) go()
  }
  private look(): void {
    this.goOn()
    if (this.programs.size + this.remaining.size === 0) return
    this.mustCollect = true
    if (this.isCollecting) return
    this.collect().catch((error: unknown) => {
      // The end came while it waited for the lock.
      if (!this.isStopped) throw error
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
    const { kernel, slot, ended, programs, remaining } = this
    if (this.isStopped) return false
    const errno = await this.call(() => kernel.wait(slot, WaitFor.Any, 0, true, ended))
    if (errno !== 0 || ended[0] === 0) return false
    const [pid, status] = ended as unknown as readonly [number, number]
    const child = programs.get(pid)
    programs.delete(pid)
    this.notices.sooner()
    if (!child) return true
    remaining.set(pid, child)
    child.over.resolve(status)
    return true
  }
  private async askWhoIsLeft(app: number, { left }: Child): Promise<void> {
    if (this.isStopped || (await this.call(() => appCount(this.kernel, app))) > 0) return
    this.remaining.delete(app)
    left.resolve()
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
