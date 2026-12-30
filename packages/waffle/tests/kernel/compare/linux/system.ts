/** A system on real Linux with the files and the users of the tests, and a program in it that calls. */
import { makeTask, type Task } from "../../../../kernel/worker/task/task.ts"
import { Making, type Order, type Owner } from "../../../../kernel/core/making.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { FURNITURE, LONGER, TOOL, USERS, type World } from "../../world.ts"
import { type Case, prepareWith } from "../case.ts"
import { type Answer, Program } from "../program.ts"
import { Call, errnoOf, NotOnLinux } from "./call.ts"
import { makeOnLinux } from "./calls.ts"
import { At, EXIT_CODE_AT, NOFILE, Sys } from "./numbers.ts"
import { Observer } from "./observer.ts"
import { type Caller, LEFT, nap, Sandbox, TOO_MANY } from "./sandbox.ts"

/** The clock of its files goes on in steps of a few milliseconds. */
const STEP_MS = 12
const NS_PER_MS = 1_000_000n
const [FILE_MODE, DIRECTORY_MODE] = [0o644, 0o755] as const
const FIFO = 0o010000
const ROOT: Owner = { uid: 0, gid: 0 }
/** They are there already, from the real system. */
const DEVICES = "/dev/"
const parentOf = (path: string): string => path.slice(0, path.lastIndexOf("/")) || "/"

/** Makes what a list says, see `kernel/core/making.ts`. */
class Furnisher {
  private readonly owners = new Map([
    ["/", ROOT],
    ["/dev", ROOT],
  ])
  constructor(private readonly observer: Observer) {}
  make(order: Order): void {
    const { path } = order
    if (path.startsWith(DEVICES)) return
    const owner = this.above(path)
    if (order.kind === Making.DIRECTORY)
      this.directory(path, order.mode ?? DIRECTORY_MODE, order.owner)
    else if (order.kind === Making.TEXT)
      this.file(path, order.bytes, order.mode ?? FILE_MODE, owner)
    else if (order.kind === Making.LATER) this.file(path, TOOL, order.mode ?? FILE_MODE, owner)
    else if (order.kind === Making.LINK)
      this.observer.sys(Sys.SYMLINKAT, [order.target, path], null, At.CWD, null)
    else throw new NotOnLinux(`an order of kind ${order.kind}`)
  }
  /** Whom all below a directory belongs to. What is missing on the way is made too. */
  private above(path: string): Owner {
    const parent = parentOf(path)
    const known = this.owners.get(parent)
    if (known) return known
    return this.directory(parent, DIRECTORY_MODE)
  }
  private directory(path: string, mode: number, given?: Owner): Owner {
    const owner = given ?? this.above(path)
    if (this.owners.has(path)) return owner
    this.observer.sys(Sys.MKDIRAT, [path], At.CWD, null, mode)
    this.owners.set(path, owner)
    this.give(path, mode, owner)
    return owner
  }
  private file(path: string, bytes: Uint8Array, mode: number, owner: Owner): void {
    this.observer.write(path, bytes)
    this.give(path, mode, owner)
  }
  private give(path: string, mode: number, { uid, gid }: Owner): void {
    this.observer.sys(Sys.FCHOWNAT, [path], At.CWD, null, uid, gid, 0)
    this.observer.sys(Sys.FCHMODAT, [path], At.CWD, null, mode)
  }
}

/** A program whose calls real Linux answers. */
class LinuxProgram extends Program {
  constructor(
    private readonly sandbox: Sandbox,
    world: World,
    override readonly signalProcess: Program["signalProcess"],
    override readonly signalGroup: Program["signalGroup"],
    override readonly end: Program["end"],
    override readonly setProcessWord: Program["setProcessWord"],
  ) {
    super(world, false)
  }
  private get caller(): Caller {
    return callerOf(this.task)
  }
  protected override make(
    _module: string,
    name: string,
    args: readonly (number | bigint)[],
  ): Answer {
    return makeOnLinux(new Call(this.sandbox, this.caller, this.bytes), name, args)
  }
  override goOn(): void {
    this.sandbox.giveUp(this.caller)
  }
  override wakeAt(): number {
    throw new NotOnLinux("threads")
  }
  override fork(): Task | number {
    const child = this.sandbox.fork(this.caller)
    if (child === LEFT) throw new NotOnLinux("a call of a program that is over")
    if (child === TOO_MANY) throw new NotOnLinux("more processes than the sandbox has")
    if (typeof child === "number") return child
    const task = makeTask(child.process, child.pid)
    this.children.push(task)
    return task
  }
  override spawn(): Task | number {
    throw new NotOnLinux("a start without a program")
  }
}
export const callerOf = ({ slot, pid }: Task): Caller => ({ process: slot, pid })

/** What a case does as the kernel, and a program or number 1 can do too. */
class LinuxKernel {
  constructor(
    private readonly sandbox: Sandbox,
    private readonly observer: Observer,
    private readonly taskIn: (slot: number) => Task,
  ) {}
  readonly signalProcess = (pid: number, signal: number): number =>
    this.observer.sys(Sys.KILL, [], pid, signal)
  readonly signalGroup = (group: number, signal: number): number => {
    const answer = this.observer.tried(Sys.KILL, [], -group, signal)
    return answer < 0 ? -errnoOf(-answer) : answer
  }
  /** The program leaves with this status, as `waitpid` tells it. */
  readonly end = (slot: number, status: number): void => {
    const code = status >>> EXIT_CODE_AT
    if (code << EXIT_CODE_AT !== status) throw new NotOnLinux("an end of a thread")
    const answer = this.sandbox.call(callerOf(this.taskIn(slot)), Sys.EXIT_GROUP, code)
    if (answer !== LEFT) throw new Error(`the program is still there: ${String(answer)}`)
  }
  readonly setProcessWord = (slot: number, field: P, value: number): void => {
    const task = this.taskIn(slot)
    if (field === P.Uid) {
      if (this.sandbox.call(callerOf(task), Sys.SETRESUID, value, value, value) !== 0n)
        throw new Error(`no user ${value}`)
      return
    }
    if (field !== P.FileLimit) throw new NotOnLinux(`word ${P[field]} of a process`)
    this.observer.give(BigInt(value), BigInt(value))
    this.observer.sys(Sys.PRLIMIT, [], task.pid, NOFILE, this.observer.out, 0)
  }
}

/** What a case may take of its world beside the calls of a program. All else only Waffle has. */
function worldOf(tasks: Task[], observer: Observer, kernel: LinuxKernel): World {
  const root = {
    mount: (path: string, _pages?: number, mode = DIRECTORY_MODE): void => {
      const texts = ["tmpfs", path, "tmpfs", `mode=${mode.toString(8)}`]
      const MS_NOATIME = 1024
      observer.sys(Sys.MOUNT, texts, null, null, null, MS_NOATIME, null)
    },
  }
  const mkfifo = (path: string, mode: number): number =>
    observer.tried(Sys.MKNODAT, [path], At.CWD, null, FIFO | mode, 0) ||
    observer.tried(Sys.FCHMODAT, [path], At.CWD, null, mode)
  const known: Readonly<Record<string, unknown>> = {
    seat: { proc: tasks[0] },
    tasks,
    root: only("root.", { ...root, mkfifo }),
    kernel: only("kernel.", { ...kernel }),
  }
  return only("", known) as World
}
function only(place: string, known: Readonly<Record<string, unknown>>): unknown {
  return new Proxy(known, {
    get(target, name) {
      if (typeof name === "string" && Object.hasOwn(target, name)) return target[name]
      throw new NotOnLinux(`\`world.${place}${String(name)}\``)
    },
  })
}

export class LinuxSystem {
  private constructor(
    readonly sandbox: Sandbox,
    readonly observer: Observer,
    readonly program: Program,
    /** When the preparations and the call began, in nanoseconds since 1970. */
    readonly moments: { readonly before: bigint; now: bigint },
  ) {}
  /** `caller` is from `buildCaller`. */
  static async make(caller: string, scratch: string): Promise<LinuxSystem> {
    const before = BigInt(Date.now() - STEP_MS) * NS_PER_MS
    const sandbox = await Sandbox.make(caller, scratch)
    try {
      return LinuxSystem.on(sandbox, before)
    } catch (error) {
      await sandbox.close()
      throw error
    }
  }
  private static on(sandbox: Sandbox, before: bigint): LinuxSystem {
    const observer = new Observer(sandbox)
    const furnisher = new Furnisher(observer)
    for (const order of FURNITURE) furnisher.make(order)
    furnisher.make({ kind: Making.TEXT, ...LONGER })
    const FIRST_PID = 2
    const tasks = USERS.map((_, i) => makeTask(i, FIRST_PID + i))
    const taskIn = (slot: number): Task => {
      const task = tasks.concat(program.children).find((one) => one.slot === slot)
      if (!task) throw new Error(`no process ${slot}`)
      return task
    }
    const kernel = new LinuxKernel(sandbox, observer, taskIn)
    const program: LinuxProgram = new LinuxProgram(
      sandbox,
      worldOf(tasks, observer, kernel),
      kernel.signalProcess,
      kernel.signalGroup,
      kernel.end,
      kernel.setProcessWord,
    )
    for (const task of tasks)
      if (program.as(task).call("chdir", "/open") !== 0) throw new Error("no /open")
    program.as(0)
    return new LinuxSystem(sandbox, observer, program, { before, now: 0n })
  }
  /** Makes the preparations of a case. What comes after it is told as `now`. */
  prepare(tried: Case): void {
    const { isLost, needsThreads, buries } = tried
    if (isLost) throw new NotOnLinux("a Worker that ends")
    if (needsThreads) throw new NotOnLinux("threads")
    if (buries !== undefined) throw new NotOnLinux("a Worker that ends")
    prepareWith(this.program, tried)
    nap(STEP_MS)
    this.moments.now = BigInt(Date.now()) * NS_PER_MS
    nap(STEP_MS)
  }
  close(): Promise<void> {
    return this.sandbox.close()
  }
}
