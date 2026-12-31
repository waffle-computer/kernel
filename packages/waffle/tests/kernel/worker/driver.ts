/** The driver owns a page process on the same Worker as the programs it starts. */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { codeOf, startErrnoOf, valueOf } from "../../../kernel/abi/child-status.ts"
import { ChildCode } from "../../../kernel/abi/wire.ts"
import {
  CombinedCalls,
  type PipePair,
  type RustCore,
  type Terminals,
} from "../../../kernel/core.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { required } from "../../../kernel/core/host/worker-in-rust.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import { Notices } from "../../../kernel/page/own/notices.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { KernelError } from "../../../kernel/tables/kernel-error.ts"
import {
  Access,
  Errno,
  F,
  FD_CLOEXEC,
  FD_PREOPEN,
  FILE_ACCESS,
  P,
  USER,
} from "../../../kernel/tables/layout.ts"
import { WaitEvent, WaitFor, WaitHow } from "../../../kernel/tables/process.ts"
import { type Screen, Screens } from "../../../kernel/terminals/screen.ts"
import { Typed } from "../../../kernel/terminals/typed.ts"
import { packStart, type StartRequest } from "../../../kernel/worker/start-request.ts"
import type { WorkerCalls } from "../../../kernel/worker/task/binding.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { comparisonKernel, createHost, endProcess, ProcessCalls, startFor } from "../processes.ts"

export type Sink = (bytes: Uint8Array) => void
export interface Launch {
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly stdin?: Uint8Array
  readonly stdout: Sink
  readonly stderr: Sink
  /**
   * Hand output over within the write instead of when the Worker next changes turn, up to a slice later. Whoever takes
   * times from output needs this, or short work looks shorter than it is.
   */
  readonly atOnce?: boolean
  /** Whom it runs as, in the group with the same number. `USER` when nobody says. */
  readonly user?: number
  /** It begins as process number 1. When it ends, or asks for it, the whole system does. See `whenOver`. */
  readonly isFirst?: boolean
  /** A terminal instead of pipes: `stdout` gets all of its output. */
  readonly terminal?: {
    readonly rows: number
    readonly columns: number
    readonly onReady: (terminal: Terminal) => void
  }
}
export interface ExitStatus {
  readonly code: number
  readonly signal: number
}
export interface Result {
  readonly out: string
  readonly err: string
  readonly status: number
  readonly ms: number
}
/** What the driver needs from the Worker it runs in. */
export interface Runner {
  readonly calls: WorkerCalls
  readonly core: RustCore | undefined
  wait(p: Task): Promise<void>
}
export const ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/home/user",
  TERM: "xterm-256color",
  TMPDIR: "/tmp",
  LC_ALL: "C",
}
export const DASH = "/usr/bin/dash"
const SIGNALLED = 128
const CHUNK = 65536
const ROOT_FD = 3
const READ_AND_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
const WAIT_FOR_EXIT = WaitEvent.Ended << WaitHow.EVENTS_SHIFT
const READ_ONLY = { flags: 0, access: Access.Read, follow: true, fdFlags: 0, mode: 0 }

type Command = Pick<Launch, "argv" | "env" | "cwd" | "user" | "isFirst"> & {
  readonly gateway?: number
}
type Descriptors = StartRequest["descriptors"]

function checked(n: number, what: string): number {
  if (n < 0) throw new KernelError(-n, what)
  return n
}

/** One parent per command, including concurrent shells. Ending it also closes gifts left by an interrupted start. */
export class Driver {
  private readonly task: Task
  private readonly out = new Int32Array(2)
  private readonly kernel
  private readonly slot
  private readonly pipes
  private readonly processes

  constructor(
    private readonly runner: Runner,
    user = USER,
  ) {
    const {
      calls: { kernel },
      core,
    } = runner
    this.kernel = kernel
    this.processes = new ProcessCalls(kernel)
    const slot = createHost(kernel, kernel.worker, user, user)
    this.slot = slot
    this.task = makeTask(slot, kernel.proc(slot, P.Pid))
    this.task.outside = true
    if (core)
      this.pipes = new PipesInRust(
        { ready: core, view: new DataView(kernel.memory), bytes: kernel.bytes },
        slot,
      )
  }

  async settle(): Promise<void> {
    const { core, calls } = this.runner
    const { slot } = this
    if (core) return void checked(required(core.settleIn(slot)), "/")
    if (!(calls instanceof CombinedCalls)) throw new Error("no core to open the root")
    const { files } = calls
    checked(await files.patient(() => calls.enter(slot, ROOT_INO, "/")), "/")
    for (let fd = 0; fd <= ROOT_FD; fd++) {
      const flags = fd === ROOT_FD ? FD_PREOPEN : 0
      const opened = await files.patient(() =>
        calls.openIn(this.task, ROOT_INO, "/", true, 0, Access.Read, 0, 0, flags),
      )
      if (checked(opened, "/") !== fd) throw new Error("wrong root descriptor")
    }
    for (let fd = 0; fd < ROOT_FD; fd++) this.close(fd)
  }

  start(
    { argv, env, cwd = "/", user = USER, gateway = 0, isFirst = false }: Command,
    descriptors: Descriptors,
    terminal?: number,
  ): number {
    const request = packStart({
      path: argv[0]!,
      argv,
      env,
      cwd,
      uid: user,
      gid: user,
      descriptors,
      gateway,
      ...(terminal !== undefined && { terminal }),
    })
    const pid = checked(startFor(this.kernel, this.slot, request, isFirst), argv[0]!)
    if (!pid) throw new KernelError(Errno.SRCH, "lost program start")
    // A terminal supplies the same descriptor three times.
    for (const fd of new Set(descriptors)) this.close(fd)
    return pid
  }

  terminal(rows: number, columns: number, comparison?: Terminals) {
    const { core } = this.runner
    const { kernel, slot } = this
    const tables = core
      ? new TerminalsInRust({ kernel, forNotes: core })
      : (comparison ?? addedTo(comparisonKernel(kernel)).terminals)
    const terminal = checked(makeTerminal(tables, rows, columns), "no terminal")
    try {
      const fd = checked(openSide(tables, slot, terminal), "no terminal descriptor")
      return { tables, terminal, fd }
    } catch (error) {
      tables.askEnd(terminal)
      throw error
    }
  }

  private close(fd: number): void {
    this.processes.close(this.slot, fd)
  }
  end(): void {
    this.runner.calls.atOnce.delete(this.slot)
    endProcess(this.kernel, this.slot, 0)
  }

  private status(pid: number): ExitStatus | undefined {
    const { core } = this.runner
    const { slot, out } = this
    if (!core) {
      const answer = comparisonKernel(this.kernel).wait(slot, WaitFor.Pid, pid, true, out)
      if (answer === BLOCK) return
      checked(answer, "wait")
      return exit(pid, out[0]!, out[1]!)
    }
    const { answer, value, status } = required(core.wait(slot, WaitFor.Pid, pid, WAIT_FOR_EXIT))
    if (answer === Answer.NOT_YET) return
    checked(answer, "wait")
    return exit(pid, value, status)
  }

  async collect(pid: number, transfer?: () => boolean): Promise<ExitStatus> {
    let status: ExitStatus | undefined
    for (;;) {
      // Keep the first observation across input, both drains and wait. Any one of them can wake the parent.
      const seen = this.kernel.proc(this.slot, P.Wake)
      const drained = transfer?.() ?? true
      status ??= this.status(pid)
      if (status && drained) return status
      this.kernel.parkedAt = seen
      await this.runner.wait(this.task)
    }
  }

  private pairs(count: number): readonly PipePair[] {
    const pairs = this.processes.pipes(this.slot, count)
    if (typeof pairs === "number") throw new KernelError(-pairs, "no pipes")
    return pairs
  }

  async command(launch: Launch): Promise<ExitStatus> {
    const { stdin, stdout, stderr, atOnce } = launch
    const [output, errors, input] = this.pairs(stdin ? 3 : 2)
    const from = input ? input[0] : await this.nullInput()
    const streams = [this.stream(output![0], stdout), this.stream(errors![0], stderr)]
    const take = this.taker(streams)
    if (atOnce) {
      this.runner.calls.atOnce.set(this.slot, take)
      take()
    }
    const pid = this.start(launch, [from, output![1], errors![1]])
    let feed = input && stdin ? this.feeder(input[1], stdin) : undefined
    return this.collect(pid, () => {
      if (feed?.()) feed = undefined
      take()
      return streams.every((stream) => !stream.open)
    })
  }

  private async nullInput(): Promise<number> {
    const { calls } = this.runner
    const by = new Unfinished(this.slot)
    const open = () => calls.openForChild(this.task, "/dev/null", READ_ONLY, by)
    return checked(await calls.files.patient(open, by), "/dev/null")
  }

  private writer(fd: number): (bytes: Uint8Array) => number {
    const { pipes, kernel, slot } = this
    if (pipes) return (bytes) => required(pipes.write(fd, bytes))
    const pipe = kernel.fileWord(kernel.file(slot, fd), F.Target)
    return (bytes) => comparisonKernel(kernel).writePipe(slot, pipe, false, bytes)
  }

  private feeder(fd: number, bytes: Uint8Array): () => boolean {
    const write = this.writer(fd)
    let fed = 0
    return () => {
      const n = fed === bytes.length ? 0 : write(bytes.subarray(fed))
      if (n === BLOCK) return false
      if (n !== -Errno.PIPE) {
        fed += checked(n, "write")
        if (fed < bytes.length) return false
      }
      this.close(fd)
      return true
    }
  }

  private stream(fd: number, sink: Sink): Stream {
    const { kernel, slot, pipes } = this
    if (pipes) return { open: true, sink, read: () => required(pipes.read(fd, CHUNK)) }
    const pipe = kernel.fileWord(kernel.file(slot, fd), F.Target)
    const buffer = new Uint8Array(CHUNK)
    const read = () => {
      const n = comparisonKernel(kernel).readPipe(slot, pipe, false, buffer)
      return n > 0 ? buffer.slice(0, n) : n
    }
    return { open: true, sink, read }
  }

  private taker(streams: readonly Stream[]): () => void {
    let taking = false
    return () => {
      if (taking) return
      taking = true
      // A synchronous wake can run this on a program's stack, in the middle of its own wait.
      const { parkedAt } = this.kernel
      try {
        for (const stream of streams) drain(stream)
      } finally {
        this.kernel.parkedAt = parkedAt
        taking = false
      }
    }
  }
}

interface Stream {
  readonly read: () => Uint8Array | number
  readonly sink: Sink
  open: boolean
}
function drain(stream: Stream): void {
  while (stream.open) {
    const next = stream.read()
    if (next === BLOCK) return
    if (typeof next !== "number") stream.sink(next)
    else {
      checked(next, "read")
      stream.open = false
    }
  }
}

function exit(wanted: number, pid: number, status: number): ExitStatus {
  if (pid !== wanted) throw new Error(`wait for ${wanted} returned ${pid}`)
  const errno = startErrnoOf(status)
  if (errno) throw new KernelError(errno, "program could not start")
  const value = valueOf(status)
  return codeOf(status) === ChildCode.KILLED
    ? { code: 0, signal: value }
    : { code: value, signal: 0 }
}

type TerminalTables = Terminals | TerminalsInRust
function makeTerminal(tables: TerminalTables, rows: number, columns: number): number {
  if (tables instanceof TerminalsInRust) return tables.make(rows, columns, 0, false)
  return tables.kernel.update(() => tables.createForPage(rows, columns, 0, false))
}
function openSide(tables: TerminalTables, slot: number, terminal: number): number {
  if (tables instanceof TerminalsInRust) return tables.open(slot, terminal)
  return tables.kernel.update(() => tables.open(slot, terminal, READ_AND_WRITE, FD_CLOEXEC, false))
}

export class Terminal {
  constructor(
    private readonly screen: Screen,
    private readonly input: Typed,
  ) {}
  get terminal(): number {
    return this.screen.terminal
  }
  type(bytes: Uint8Array): void {
    if (this.screen.isClosed) return
    this.input.add(bytes)
    this.screen.typed()
  }
}

async function show(screen: Screen, sink: Sink): Promise<void> {
  for (let bytes = await screen.read(); bytes; bytes = await screen.read()) sink(bytes)
}

async function interactive(driver: Driver, launch: Launch, plan: NonNullable<Launch["terminal"]>) {
  const { tables, terminal, fd } = driver.terminal(plan.rows, plan.columns)
  const notices = new Notices(tables.kernel.words)
  const input = new Typed()
  const screen = new Screens(tables, notices).attach(terminal, input)
  try {
    plan.onReady(new Terminal(screen, input))
    const pid = driver.start(launch, [fd, fd, fd], terminal)
    const ended = driver.collect(pid).finally(() => screen.last())
    const [status] = await Promise.all([ended, show(screen, launch.stdout)])
    return status
  } finally {
    screen.close()
    notices.stop()
  }
}

export async function run(runner: Runner, launch: Launch): Promise<ExitStatus> {
  const driver = new Driver(runner, launch.user)
  try {
    await driver.settle()
    if (launch.terminal) return await interactive(driver, launch, launch.terminal)
    return await driver.command(launch)
  } finally {
    driver.end()
  }
}

export async function sh(
  runner: Runner,
  script: string,
  more: Partial<Launch> = {},
): Promise<Result> {
  const text = new TextDecoder()
  let out = ""
  let err = ""
  const started = performance.now()
  const exit = await run(runner, {
    argv: [DASH, "-c", script],
    env: ENV,
    cwd: "/work",
    stdout: (bytes) => void (out += text.decode(bytes)),
    stderr: (bytes) => void (err += text.decode(bytes)),
    ...more,
  })
  return {
    out,
    err,
    status: exit.signal ? SIGNALLED + exit.signal : exit.code,
    ms: performance.now() - started,
  }
}
