/**
 * The page as a process of its own kernel. It has one row in the tables, without a program. Its pipes and the programs that it
 * starts belong to that row, and it learns of both by the row's wake word. All that the page's groups do with processes goes
 * through here, because the core behind it may not stay TypeScript: numbers and bytes go in and out, no functions.
 */
import { block, environment, pack, packState } from "../../worker/hand-over.ts"
import { interpreterOf } from "../../abi/exec-request.ts"
import {
  Access,
  CombinedCalls,
  endEverybody,
  Errno,
  exited,
  F,
  FD_PREOPEN,
  type Files,
  Job,
  type Kernel,
  type Lifecycle,
  newStat,
  NONE,
  OpenFlag,
  P,
  PROC_BASE,
  ROOT_INO,
  Task,
  USER,
  WaitFor,
  WOULD_BLOCK,
} from "../../core.ts"
import type { SystemImage } from "../../late/system-image.ts"
import type { Notices } from "./notices.ts"

/** Descriptors 0 to 2 are free for programs, 3 is the root directory, and the page has its own ones from here on. */
const STANDARD = 3
const FIRST_OWN = 8
/** Status of a program that could not start, as in a shell. */
const CANNOT_START = 126
/** The first line of a script is looked for in so many bytes. */
const SCRIPT_LINE = 256
/** So many scripts may name each other as their interpreters. */
const MAX_SCRIPTS = 5
const WASM = [0, 0x61, 0x73, 0x6d]
const EMPTY = new Uint8Array(0)
/** Whoever has the lock for longer never gives it back. */
const LOCK_LIMIT_MS = 1_000

export class KernelError extends Error {
  constructor(
    readonly errno: number,
    what: string,
  ) {
    super(`${what}: errno ${errno}`)
  }
}

export interface StartPlan {
  readonly path: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  /** Descriptors of the page that the program gets as 0, 1 and 2, or `NONE` for one that is closed. */
  readonly descriptors: readonly [number, number, number]
}
export interface Program {
  readonly pid: number
  /** Its status word, see `exitOf`. It never settles when the runtime ends first. */
  readonly over: Promise<number>
}

/** What runs in the end: the program itself, or the interpreter that a script names. */
interface Runnable {
  readonly path: string
  readonly argv: readonly string[]
  /** Its number in the system image, or `NONE` for any other file. */
  readonly module: number
}
/** Has a Worker compile this program of the system image. Settled when all Workers can start it. */
export type Prepare = (module: number) => Promise<unknown>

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
  private readonly programs = new Map<number, (status: number) => void>()
  private readonly ended = new Int32Array(2)
  private isCollecting = false
  /** Something has changed since the last look for programs that are over. */
  private mustCollect = false
  private isStopped = false

  private constructor(
    private readonly kernel: Kernel,
    private readonly files: Files,
    private readonly image: SystemImage,
    private readonly slot: number,
    private readonly notices: Notices,
    private readonly prepare: Prepare,
  ) {
    this.calls = new CombinedCalls(kernel, files, image, NO_PROGRAM)
    this.words = kernel.words
    this.wakeAt = PROC_BASE + slot * P.WORDS + P.Wake
    this.leave = notices.watch(this.wakeAt, () => this.look())
  }

  static async open(
    kernel: Kernel,
    files: Files,
    image: SystemImage,
    notices: Notices,
    prepare: Prepare,
  ): Promise<PageProcess> {
    const slot = await underLock(kernel, () => kernel.createHost(kernel.worker))
    if (slot < 0) throw new KernelError(-slot, "no room for the page's process")
    const process = new PageProcess(kernel, files, image, slot, notices, prepare)
    await process.change(() =>
      kernel.update(() => {
        kernel.set(rowOf(slot) + P.Uid, USER)
        kernel.set(rowOf(slot) + P.Gid, USER)
      }),
    )
    await process.settleIn()
    return process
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
  /** Its row may belong to another process from then on. The programs that it started are told nothing. */
  async stop(): Promise<void> {
    if (this.isStopped) return
    this.isStopped = true
    this.leave()
    this.goOn()
    const { kernel, slot } = this
    await underLock(kernel, () => kernel.end(slot, 0), LOCK_LIMIT_MS).catch((error: unknown) => {
      // Somebody keeps the lock. The system ends without this too.
      if (!(error instanceof KernelError)) throw error
    })
  }

  // Programs

  /** Throws a `KernelError` when the program can't start. */
  async start(plan: StartPlan): Promise<Program> {
    const { kernel, slot } = this
    const program = await this.runnable(plan.path, plan.argv)
    if (program.module !== NONE) await this.prepare(program.module)
    const child = must(await this.change(() => kernel.fork(slot)), "no room for another process")
    try {
      await this.furnish(child, program, plan)
      return await this.launch(child, program, plan)
    } catch (error) {
      await this.giveUp(child)
      throw error
    }
  }
  /** What the core will do in one step one day: all that the program finds when it begins. */
  private async furnish(child: number, { path, module }: Runnable, plan: StartPlan): Promise<void> {
    const { kernel, calls } = this
    // A group of its own, so that a signal reaches what it starts too.
    await this.change(() =>
      kernel.update(() => kernel.set(rowOf(child) + P.Group, kernel.proc(child, P.Pid))),
    )
    must(await this.act(child, () => calls.enter(child, ROOT_INO, plan.cwd)), plan.cwd)
    for (const [target, fd] of plan.descriptors.entries())
      if (fd !== NONE)
        must(await this.change(() => kernel.dup(child, fd, target, true, false)), path)
    await this.change(() => kernel.prepareExec(child))
    if (module !== NONE) return
    must(await this.act(child, () => calls.openProgram(child, ROOT_INO, path)), path)
  }
  /** Hands it to a Worker, which compiles the program if it isn't one of the image. */
  private async launch(
    child: number,
    { path, argv, module }: Runnable,
    { env }: StartPlan,
  ): Promise<Program> {
    const { kernel } = this
    const pid = kernel.proc(child, P.Pid)
    const names = block(argv)
    const state = packState(new Task(child, pid))
    const given = pack(names, block(environment(env)))
    const bytes = state.length + given.length
    const first = await this.change(() => kernel.reserve(child, bytes))
    if (first === NONE) throw new KernelError(Errno.AGAIN, path)
    const data = kernel.data(first, bytes)
    data.set(state)
    data.set(given, state.length)
    kernel.commands.runs(child, path, names.bytes)
    const { promise: over, resolve } = Promise.withResolvers<number>()
    this.programs.set(pid, resolve)
    const job = { kind: Job.Exec, value: 0, arena: 0, from: 0, module, block: first, bytes }
    await this.change(() => kernel.dispatchJob(child, job, true))
    return { pid, over }
  }
  /** Nobody ever waits for this one. */
  private async giveUp(child: number): Promise<void> {
    if (this.isStopped) return
    await this.change(() => this.kernel.forgetChild(child))
    await this.change(() => this.kernel.end(child, exited(CANNOT_START)))
  }
  /** The program itself, or the interpreter that a script names, with the arguments that it gets then. */
  private async runnable(path: string, argv: readonly string[]): Promise<Runnable> {
    for (let scripts = 0; scripts <= MAX_SCRIPTS; scripts++) {
      const head = await this.headOf(path)
      if (typeof head === "number") return { path, argv, module: head }
      if (WASM.every((byte, at) => head[at] === byte)) return { path, argv, module: NONE }
      const names = interpreterOf(head)
      if (!names) throw new KernelError(Errno.NOEXEC, path)
      argv = names.concat(path, argv.slice(1))
      path = names[0]!
    }
    throw new KernelError(Errno.LOOP, path)
  }
  /** The first bytes of a file that may be run, or the number of a program of the system image. */
  private async headOf(path: string): Promise<Uint8Array | number> {
    const { files, image } = this
    const stat = newStat()
    let module = NONE
    const handle = await files.patient(() => {
      files.actFor(USER, USER)
      const errno = files.stat(ROOT_INO, path, true, stat)
      if (errno < 0) return errno
      if (!files.mayRun(stat.row)) return -Errno.ACCES
      module = stat.aux === 0 ? NONE : image.find(stat.source)
      if (module !== NONE) return 0
      // Whoever may run a file need not be allowed to read it.
      files.actFor(0, 0)
      return files.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.QUIET, 0)
    })
    must(handle, path)
    return module === NONE ? this.readHead(handle, path) : module
  }
  /** Reads and closes in a step of its own each. What comes after the open in one step would open the file again when it has to wait. */
  private async readHead(handle: number, path: string): Promise<Uint8Array> {
    const { files } = this
    const head = new Uint8Array(SCRIPT_LINE)
    try {
      return head.subarray(0, must(await files.patient(() => files.read(handle, head, 0)), path))
    } finally {
      await files.patient(() => files.close(handle))
    }
  }
  /** 0, or why not. A program that is over already is none. */
  signal(pid: number, signal: number): Promise<number> {
    return this.change(() => this.kernel.kill(pid, signal))
  }
  /** The same for the program and all that it has started, but for those that made a group of their own. */
  signalGroup(pid: number, signal: number): Promise<number> {
    return this.change(() => this.kernel.killGroup(pid, signal))
  }
  /** Kills all programs of the system, whoever started them. */
  async endPrograms(): Promise<void> {
    const { kernel } = this
    await underLock(kernel, () => kernel.update(() => endEverybody(kernel)), LOCK_LIMIT_MS)
  }

  // Pipes

  /** Two descriptors of the page: the one to read from, and the one to write to. */
  async pipe(): Promise<readonly [read: number, write: number]> {
    const { kernel, slot } = this
    const pair = await this.change(() => kernel.pipe(slot, true))
    if (typeof pair === "number") throw new KernelError(-pair, "no pipe")
    return [await this.moveUp(pair[0]), await this.moveUp(pair[1])]
  }
  private async moveUp(fd: number): Promise<number> {
    const { kernel, slot } = this
    if (fd >= FIRST_OWN) return fd
    const own = must(
      await this.change(() => kernel.dup(slot, fd, FIRST_OWN, false, true)),
      "no pipe",
    )
    await this.close(fd)
    return own
  }
  /** The next bytes of a pipe, at most `most`. Nothing when nobody can write to it any more. */
  async take(fd: number, most: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const { kernel, slot } = this
    let bytes: Uint8Array<ArrayBuffer> = EMPTY
    const count = await this.until(() => {
      const pipe = this.pipeOf(fd)
      if (pipe === NONE) return -Errno.BADF
      bytes = new Uint8Array(Math.min(most, kernel.held(pipe)))
      return kernel.readPipe(slot, pipe, false, bytes)
    })
    return must(count, "read") > 0 ? bytes : undefined
  }
  /** How many of these bytes found room. A negative errno when nobody reads any more. */
  give(fd: number, bytes: Uint8Array): Promise<number> {
    const { kernel, slot } = this
    return this.until(() => {
      const pipe = this.pipeOf(fd)
      return pipe === NONE ? -Errno.BADF : kernel.writePipe(slot, pipe, false, bytes)
    })
  }
  async close(fd: number): Promise<void> {
    await this.change(() => this.kernel.close(this.slot, fd))
  }
  private pipeOf(fd: number): number {
    const file = this.kernel.file(this.slot, fd)
    return file < 0 ? NONE : this.kernel.fileWord(file, F.Object)
  }

  // Waiting. The page may not sleep, so it waits for the lock and for everything else in its own way.

  /** `work` makes one change of the kernel's tables. */
  private change<T>(work: () => T): Promise<T> {
    return underLock(this.kernel, () => {
      if (this.isStopped) throw new KernelError(Errno.SRCH, "the page's process is over")
      return work()
    })
  }
  /** The same with the files, for the process in `slot`. */
  private act(slot: number, work: () => number): Promise<number> {
    return this.files.patient(() => {
      this.calls.actFor(slot)
      return work()
    })
  }
  /** The same for a call that may have to wait. */
  private async until(work: () => number): Promise<number> {
    for (;;) {
      const seen = Atomics.load(this.words, this.wakeAt)
      const result = await this.change(work)
      if (result !== WOULD_BLOCK) return result
      if (Atomics.load(this.words, this.wakeAt) === seen)
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
  }
  private goOn(): void {
    for (const go of this.waiting.splice(0)) go()
  }
  private look(): void {
    this.goOn()
    if (this.programs.size === 0) return
    this.mustCollect = true
    if (this.isCollecting) return
    this.collect().catch((error: unknown) => {
      // The end came while it waited for the lock.
      if (!this.isStopped) throw error
    })
  }
  /** Takes the programs that are over out of the tables. */
  private async collect(): Promise<void> {
    this.isCollecting = true
    try {
      while (this.mustCollect && !this.isStopped) {
        this.mustCollect = false
        while (await this.collectOne());
      }
    } finally {
      this.isCollecting = false
    }
  }
  private async collectOne(): Promise<boolean> {
    const { kernel, slot, ended, programs } = this
    if (this.isStopped) return false
    const errno = await this.change(() => kernel.wait(slot, WaitFor.Any, 0, true, ended))
    if (errno !== 0 || ended[0] === 0) return false
    programs.get(ended[0]!)?.(ended[1]!)
    programs.delete(ended[0]!)
    this.notices.sooner()
    return true
  }
}

/**
 * `work` makes one change with the lock, for which the page waits. All calls of the page have the same number in the lock. So
 * another one can use it and give it back before this one goes on, and that is why it looks again right before its change.
 */
async function underLock<T>(kernel: Kernel, work: () => T, limitMs = Infinity): Promise<T> {
  const { mutex } = kernel
  let isOurs = mutex.tryTake()
  while (!isOurs) {
    if (!(await mutex.takeAsync(limitMs)))
      throw new KernelError(Errno.AGAIN, "somebody keeps the lock")
    isOurs = mutex.held()
  }
  try {
    return work()
  } finally {
    // Each change gives the lock back. There may have been none.
    if (mutex.held()) kernel.commit()
  }
}
const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS
/** A result that isn't an errno. */
function must(result: number, what: string): number {
  if (result < 0) throw new KernelError(-result, what)
  return result
}
