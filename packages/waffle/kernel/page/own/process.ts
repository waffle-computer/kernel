/**
 * The page as a process of its own kernel. It has one row in the tables, without a program. Its pipes and the programs that it
 * starts belong to that row, and it learns of both by the row's wake word. All that the page's groups do with processes goes
 * through here, because the core behind it may not stay TypeScript: numbers and bytes go in and out, no functions.
 */
import { packStart, type StartRequest } from "../../worker/start-request.ts"
import {
  Access,
  appCount,
  CombinedCalls,
  endApp,
  endEverybody,
  Errno,
  F,
  FD_CLOEXEC,
  FD_PREOPEN,
  FILE_ACCESS,
  FileKind,
  type Kernel,
  type Lifecycle,
  NONE,
  P,
  PROC_BASE,
  ROOT_INO,
  startFor,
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
const EMPTY = new Uint8Array(0)

/** Two descriptors of the page: the one to read from, and the one to write to. */
export type PipePair = readonly [read: number, write: number]
export interface StartPlan extends Omit<StartRequest, "uid" | "gid"> {
  /** Where its connections to other computers leave, see `Outside.gateway`. Without a number there are none. */
  readonly gateway?: number
}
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
    private readonly kernel: Kernel,
    private readonly files: PageFiles,
    image: SystemImage,
    private readonly slot: number,
    private readonly notices: Notices,
    private readonly ending: AbortSignal,
  ) {
    this.calls = new CombinedCalls(kernel, files, image, NO_PROGRAM)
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
  ): Promise<PageProcess> {
    const slot = await kernel.whenTaken(
      () => kernel.createHost(kernel.worker),
      undefined,
      () => signal.aborted,
    )
    if (slot === undefined) throw isOver()
    if (slot < 0) throw new KernelError(-slot, "no room for the page's process")
    const process = new PageProcess(kernel, files, image, slot, notices, ending)
    const stop = (): void => void process.stop()
    signal.addEventListener("abort", stop)
    try {
      await process.change(() => {
        kernel.set(rowOf(slot) + P.Uid, USER)
        kernel.set(rowOf(slot) + P.Gid, USER)
      })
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
    await kernel.whenTaken(() => kernel.end(slot, 0), LOCK_LIMIT_MS)
  }

  // Programs

  /** Nothing when `signal` was aborted before, or when the runtime ends. What the program itself lacks is in its status, see `exitOf`. */
  async start(
    plan: StartPlan,
    signal: AbortSignal,
    /** Throws when what the program would get is gone. Asked in the same step that starts it. */
    mustGoOn = (): void => {},
  ): Promise<Program | undefined> {
    return this.begin(startFor, plan, signal, mustGoOn)
  }
  /** The same for process number 1. There is one in the life of a system. */
  async startFirst(plan: StartPlan, mustGoOn: () => void): Promise<Program | undefined> {
    const { startFirst, forgetFirst } = await import("./first.ts")
    try {
      return await this.begin(startFirst, plan, this.ending, mustGoOn)
    } catch (error) {
      if (!(error instanceof KernelError && error.errno === Errno.EXIST))
        await this.unlessOver(() => forgetFirst(this.kernel))
      throw error
    }
  }
  private async begin(
    enter: typeof startFor,
    plan: StartPlan,
    signal: AbortSignal,
    mustGoOn: () => void,
  ): Promise<Program | undefined> {
    const { kernel, slot, programs, ending } = this
    const request = packStart({ ...plan, uid: USER, gid: USER })
    const child = new Child()
    const pid = await this.change(() => {
      if (signal.aborted || ending.aborted) return 0
      mustGoOn()
      // A program gets the gateway of the process that starts it. The page makes no connections itself.
      kernel.set(rowOf(slot) + P.Gateway, plan.gateway ?? 0)
      // The start is an update of its own, which would begin by undoing this.
      kernel.savepoint()
      const pid = enter(kernel, slot, request)
      if (pid > 0) programs.set(pid, child)
      return pid
    })
    if (must(pid, plan.path) === 0) return undefined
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
    const isDone = await kernel.whenTaken(() => (endEverybody(kernel), true), LOCK_LIMIT_MS)
    if (!isDone) throw isKept()
  }

  // Pipes

  /**
   * So many pipes in one change of the tables, all or none. If a command took them one by one, many at once could each get a
   * first one, and then nobody would find the rest.
   */
  async pipes(count: number): Promise<readonly PipePair[]> {
    const pairs = await this.change(() => {
      const made: PipePair[] = []
      while (made.length < count) {
        const pair = this.newPair()
        if (typeof pair === "number") {
          this.kernel.undoAll()
          return pair
        }
        made.push(pair)
      }
      return made
    })
    if (typeof pairs === "number") throw new KernelError(-pairs, "no pipe")
    return pairs
  }
  /** Part of a change. When it answers an errno, that change has to be taken back. */
  private newPair(): PipePair | number {
    const pipe = this.kernel.newPipe(this.slot)
    if (pipe === NONE) return -Errno.NFILE
    const read = this.openEnd(pipe, FileKind.PipeRead, Access.Read)
    if (read < 0) return read
    const write = this.openEnd(pipe, FileKind.PipeWrite, Access.Write)
    return write < 0 ? write : [read, write]
  }
  private openEnd(pipe: number, kind: FileKind, access: Access): number {
    const { kernel, slot } = this
    const file = kernel.newFile(kind, pipe, access << FILE_ACCESS, slot)
    return file === NONE ? -Errno.NFILE : kernel.bind(slot, 0, file, FD_CLOEXEC)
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
    const { kernel, slot } = this
    let bytes: Uint8Array<ArrayBuffer> = EMPTY
    const count = await this.until(() => {
      const pipe = this.pipeOf(fd)
      if (pipe === NONE) return -Errno.BADF
      bytes = new Uint8Array(Math.min(most, kernel.held(pipe)))
      const isLast = isEnough()
      const count = kernel.readPipe(slot, pipe, isLast, bytes)
      return isLast && count === -Errno.AGAIN ? 0 : count
    })
    this.hasSpoken()
    return must(count, "read") > 0 ? bytes : undefined
  }
  /** What programs print on a terminal comes another way. */
  hasSpoken(): void {
    this.speaking.resolve()
  }
  /** How many of these bytes found room. A negative errno when nobody reads any more. */
  give(fd: number, bytes: Uint8Array): Promise<number> {
    const { kernel, slot } = this
    return this.until(() => {
      const pipe = this.pipeOf(fd)
      return pipe === NONE ? -Errno.BADF : kernel.writePipe(slot, pipe, false, bytes)
    })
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
    return (await this.change(() => this.readersGone(fd, true))) !== 0
  }
  /** 0 when there are some. Without `now` it waits instead. */
  private readersGone(fd: number, now: boolean): number {
    return this.kernel.poll(this.slot, [{ fd, want: 0, revents: 0 }], now)
  }
  async close(fd: number): Promise<void> {
    await this.change(() => this.kernel.close(this.slot, fd))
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
   * `work` makes one change of the kernel's tables. Whoever still waits for the lock at the end, or after `limitMs`, goes on then
   * and gets an error.
   */
  private async change<T>(work: UnderLock<T>, limitMs?: number): Promise<T> {
    const done = await this.whenTaken(work, limitMs)
    if (!done) throw this.isStopped ? isOver() : isKept()
    return done.answer
  }
  /** The same for a change that nobody needs any more when the runtime has ended. */
  private async unlessOver(work: UnderLock<unknown>): Promise<void> {
    await this.whenTaken(work)
  }
  /** Nothing once the page's process is over. A Worker may keep the lock for good, so whoever waits for it asks that too. */
  private whenTaken<T>(
    work: UnderLock<T>,
    limitMs?: number,
  ): Promise<{ readonly answer: T } | undefined> {
    const isPointless = (): boolean => this.isStopped
    return this.kernel.whenTaken(
      () => (this.isStopped ? undefined : { answer: work() }),
      limitMs,
      isPointless,
    )
  }
  /** The same with the files, for the process in `slot`. */
  private act(slot: number, work: () => number): Promise<number> {
    return this.files.patient(() => {
      if (this.isStopped) throw isOver()
      this.calls.actFor(slot)
      return work()
    })
  }
  /** The same for a call that may have to wait. */
  private async until(work: () => number): Promise<number> {
    for (;;) {
      const seen = Atomics.load(this.words, this.wakeAt)
      const { wakes } = this
      const result = await this.change(work)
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
    const errno = await this.change(() => kernel.wait(slot, WaitFor.Any, 0, true, ended))
    if (errno !== 0 || ended[0] === 0) return false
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
  private async askWhoIsLeft(app: number, { left }: Child): Promise<void> {
    if (this.isStopped || (await this.change(() => appCount(this.kernel, app))) > 0) return
    this.remaining.delete(app)
    left.resolve()
  }
}

const isOver = (): KernelError => new KernelError(Errno.SRCH, "the page's process is over")
const isKept = (): KernelError => new KernelError(Errno.AGAIN, "somebody keeps the lock")
const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
/** A result that isn't an errno. */
function must(result: number, what: string): number {
  if (result < 0) throw new KernelError(-result, what)
  return result
}
