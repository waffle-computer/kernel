/** Programs beside the page, on the same tables: what they change, and what they see. Nothing of it is there before a test asks for it. */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { forkProcess, setProcessWord } from "../processes.ts"
import { FdFlag, Open } from "../../../kernel/abi/wire.ts"
import type { Order } from "../../../kernel/core/making.ts"
import { AT_CWD, Callers, type Root, type Seen } from "../callers.ts"
import { Ended } from "../compare/program.ts"
import { Access, F, FileKind, P, ProcState, USER } from "../../../kernel/tables/layout.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import type { Question } from "../../../kernel/worker/task/questions.ts"
import type { RustCore } from "../core.ts"
import { answering, newTask, newWorker, type User, type World } from "../world.ts"

/** A Worker of the page's tables, with the core that the test file has chosen. */
export function workerOn(...given: Parameters<typeof newWorker>): World {
  if (!answering.isChosen) throw new Error("no core: call `chooseForFile` of scene.ts first")
  return newWorker(...given)
}

/** The page starts its Workers from the lowest number on, and never so many in a test. */
const WORKER = 6
const SYSTEM: User = { uid: 0, gid: 0 }
const PROGRAM: User = { uid: USER, gid: USER }
const FILE_MODE = 0o644
/** Behind these is a file of the store. */
const STORED: ReadonlySet<number> = new Set([
  FileKind.Regular,
  FileKind.Directory,
  FileKind.Device,
  FileKind.Image,
  FileKind.Computed,
])
const DIRECTORY_MODE = 0o755

interface Opening {
  readonly how?: number
  readonly access?: number
  readonly flags?: number
}
/** Each write goes behind all that is in the file. */
export const APPENDING: Opening = { access: Access.Write, flags: FdFlag.APPEND }
/** Whether a call ended because the program would sleep in it. It can be made again. */
export const isWaiting = (error: unknown): boolean =>
  error instanceof Error && error.message.endsWith(` ${Ended.WAITS}`)
/** Whether a call ended because somebody has killed the program. */
export const isLeaving = (error: unknown): boolean =>
  error instanceof Error && error.message.endsWith(` ${Ended.LEFT}`)
/** Does `work` until none of its calls has to wait for the disk, which lives in this thread. */
export async function patiently<T>(work: () => T): Promise<T> {
  for (;;) {
    try {
      return work()
    } catch (error) {
      if (!isWaiting(error)) throw error
      await Bun.sleep(1)
    }
  }
}
/** A program of one user, with whole paths. Each call answers as `callers.ts` says: 0 or a negative errno. */
export class Someone {
  private by: Callers
  constructor(
    private readonly world: World,
    readonly task: Task,
  ) {
    this.by = new Callers(world)
  }
  /**
   * What it has asked the page for in a call that waits stays asked, and the same call gets the answer when it is made again, as a
   * thread does that has slept in it. The calls that waited themselves would take the next one for what a signal handler does.
   */
  private do<T>(work: (by: Callers) => T): T {
    try {
      return work(this.by)
    } catch (error) {
      this.by = new Callers(this.world)
      throw error
    }
  }
  mkdir(path: string, mode = DIRECTORY_MODE): number {
    return this.do((by) => by.mkdir(this.task, AT_CWD, path, mode))
  }
  rmdir(path: string): number {
    return this.do((by) => by.rmdir(this.task, AT_CWD, path))
  }
  unlink(path: string): number {
    return this.do((by) => by.unlink(this.task, AT_CWD, path))
  }
  rename(path: string, name: string): number {
    return this.do((by) => by.rename(this.task, AT_CWD, path, AT_CWD, name))
  }
  link(path: string, name: string): number {
    return this.do((by) => by.link(this.task, AT_CWD, path, false, AT_CWD, name))
  }
  symlink(target: string, path: string): number {
    return this.do((by) => by.symlink(this.task, target, AT_CWD, path))
  }
  stat(path: string, follow = true): Seen | number {
    return this.do((by) => by.stat(this.task, AT_CWD, path, follow))
  }
  fstat(fd: number): Seen | number {
    return this.do((by) => by.fstat(this.task, fd))
  }
  /** A descriptor. */
  open(path: string, { how = 0, access = Access.Read, flags = 0 }: Opening = {}): number {
    return this.do((by) => by.open(this.task, AT_CWD, path, true, how, access, flags, FILE_MODE))
  }
  close(fd: number): number {
    return this.do((by) => by.close(this.task, fd))
  }
  setFlags(fd: number, flags: FdFlag | 0): number {
    return this.do((by) => by.setFlags(this.task, fd, flags))
  }
  /** Answers how many bytes came. */
  readFrom(fd: number, into: Uint8Array): number {
    return this.do((by) => by.read(this.task, fd, into))
  }
  /** Answers how many bytes went in. */
  writeTo(fd: number, bytes: Uint8Array): number {
    return this.do((by) => by.write(this.task, fd, bytes))
  }
  /** Over the first bytes of a file, which is made when it isn't there. Answers how many went in. */
  write(path: string, bytes: Uint8Array): number {
    return this.put(bytes, this.open(path, { how: Open.CREAT, access: Access.Write }))
  }
  /** Behind all that is in a file. */
  append(path: string, bytes: Uint8Array): number {
    return this.put(bytes, this.open(path, APPENDING))
  }
  private put(bytes: Uint8Array, fd: number): number {
    if (fd < 0) return fd
    const count = this.writeTo(fd, bytes)
    return this.close(fd) || count
  }
}

/** The programs of a Worker ask `tell` for what is still to come. */
export function askThrough({ kernel, files }: World, tell: (question: Question) => void): void {
  files.questions.tell = tell
  const core = kernel.core as RustCore | undefined
  core?.askThrough(files.questions)
}

export class Beside {
  private made: World | undefined
  /** Root has the first one. */
  private readonly tasks: Task[] = []
  private readonly programs = new Map<User, Someone>()
  constructor(
    private readonly memory: SharedArrayBuffer,
    private readonly at: KernelLayout,
  ) {}
  /** Makes what a test needs, and looks at everything. */
  get root(): Root {
    return this.world.root
  }
  /** Who has what the page makes for programs. */
  get user(): Someone {
    return this.programOf(PROGRAM)
  }
  /** A program of root. What `root` makes belongs to whoever has the directory, and what this one makes is root's. */
  get system(): Someone {
    return this.programOf(SYSTEM)
  }
  /** The program of a process that a test has already. */
  programIn(slot: number): Someone {
    const { world } = this
    return new Someone(world, makeTask(slot, world.kernel.proc(slot, P.Pid)))
  }
  /** Whom its programs ask for what is still to come. */
  set onQuestion(tell: (question: Question) => void) {
    askThrough(this.world, tell)
  }
  /** One more process, of root. */
  newProcess(): Task {
    return this.process(SYSTEM)
  }
  /** A child with the same files. */
  fork(parent: Task): Task {
    const { kernel } = this.world
    const slot = forkProcess(kernel, parent.slot)
    if (slot < 0) throw new Error(`no child: ${slot}`)
    return this.keep(makeTask(slot, kernel.proc(slot, P.Pid)))
  }
  private programOf(user: User): Someone {
    const known = this.programs.get(user)
    if (known) return known
    const { world } = this
    const task = user === SYSTEM ? this.tasks[0]! : this.process(user)
    const program = new Someone(world, task)
    this.programs.set(user, program)
    return program
  }
  get world(): World {
    const { tables, tasks } = this
    if (tasks.length === 0) this.keep(newTask(tables, SYSTEM))
    return tables
  }
  /** What is there before the first process, whose number is 1. */
  make(orders: readonly Order[]): void {
    this.tables.make(orders)
  }
  private get tables(): World {
    if (this.made) return this.made
    this.made = workerOn(this.memory, this.at, WORKER, this.tasks)
    const { kernel, files } = this.made
    // All of it runs in the thread of the page, which would wait for itself.
    kernel.mutex.mayPark = files.lock.mayPark = false
    return this.made
  }
  /** How many of its processes live. */
  get living(): number {
    return this.lives.length
  }
  /** How many files of the tables they have open. Each has its directory, too. */
  get openFiles(): number {
    return this.lives.reduce((count, task) => count + 1 + this.filesOf(task), 0)
  }
  private get lives(): readonly Task[] {
    const { made, tasks } = this
    if (!made) return []
    const { kernel } = made
    return tasks.filter(
      ({ slot, pid }) =>
        kernel.proc(slot, P.Pid) === pid && kernel.proc(slot, P.State) === ProcState.Running,
    )
  }
  private filesOf({ slot }: Task): number {
    const { kernel } = this.world
    const fds = Array.from({ length: kernel.fdHigh(slot) }, (_, fd) => kernel.file(slot, fd))
    return fds.filter((file) => file >= 0 && STORED.has(kernel.fileWord(file, F.Kind))).length
  }
  private process(user: User): Task {
    return this.keep(newTask(this.world, user))
  }
  private keep(task: Task): Task {
    setProcessWord(this.tables.kernel, task.slot, P.Worker, WORKER)
    this.tasks.push(task)
    return task
  }
}
