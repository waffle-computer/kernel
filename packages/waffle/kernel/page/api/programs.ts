/** Programs that the page starts. Each command is a tree: one child of the page's process, with all that this one starts in turn. */
import type { Runtime } from "../../../runtime.ts"
import {
  checkedSignal,
  CommandLeaderExit,
  type ProcessExit,
  type ProcessSignal,
  Signal,
} from "../../../proc/types.ts"
import { Errno } from "../../tables/layout.ts"
import { unlessTold } from "../../core.ts"
import { exitOf, startFailure } from "../own/exits.ts"
import { KernelError } from "../../tables/kernel-error.ts"
import type { PageProcess, Program } from "../own/process.ts"
import { unless } from "../own/unless.ts"
import type {
  CommandOptions,
  CommandOutput,
  CommandResult,
  RunningCommand,
} from "../types/commands.ts"
import { snapshotCommand } from "./command-options.ts"
import { type OpenGateway, WayOut } from "./network/way-out.ts"
import { refuse } from "./not-built.ts"
import type { Page, Started } from "./page.ts"
import type { OpenStreams, Outputs, Streams } from "./streams.ts"
import { busyTerminal, streamsFor } from "./terminals/streams.ts"
import type { GraphicsPrograms } from "./windows.ts"

export type ProgramsApi = Pick<Runtime, "run" | "spawn">

const StopRequest = { KILL: "kill", DEADLINE: "deadline" } as const
type StopRequest = (typeof StopRequest)[keyof typeof StopRequest]

export function programsOf(
  page: Page,
  open: OpenStreams,
  openGateway: OpenGateway,
  graphics: GraphicsPrograms,
): ProgramsApi {
  const spawn: ProgramsApi["spawn"] = (executable, args = [], options = {}) => {
    page.ending.mustGoOn()
    const input = snapshotCommand(executable, { ...options, args, filesystem: "runtime-root" })
    refuse(input, ["audio", "media"])
    if (input.graphics) graphics.check(input.graphics)
    page.use.start()
    const wayOut = new WayOut(openGateway, input.networkEgress)
    return new Command(
      page,
      streamsFor(page, input.terminal, open),
      wayOut,
      executable,
      input,
      graphics,
    )
  }
  return { spawn, run: async (...given) => spawn(...given).result }
}

class Command implements RunningCommand {
  readonly result: Promise<CommandResult>
  /** Aborted when somebody has asked for the end. A start that is under way is given up then. */
  private readonly stopping = new AbortController()
  private stopRequested: StopRequest | undefined
  /** The program once it runs, or nothing when it never will. */
  private readonly begun = Promise.withResolvers<Program | undefined>()
  /** Settled when every signal so far was sent. */
  private signaled: Promise<unknown> = Promise.resolve()
  private isSettled = false

  constructor(
    private readonly page: Page,
    private readonly open: OpenStreams,
    private readonly wayOut: WayOut,
    private readonly executable: string,
    private readonly input: CommandOptions,
    private readonly graphics: GraphicsPrograms,
  ) {
    const { deadlineMs } = input
    const deadline =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => this.stop(StopRequest.DEADLINE), deadlineMs)
    const { promise: disposed, reject } = Promise.withResolvers<never>()
    const giveUp = (): void =>
      reject(page.ending.failure ?? new Error("Runtime was disposed while running a command"))
    const { signal } = page.ending
    signal.addEventListener("abort", giveUp)
    this.result = Promise.race([this.go(), disposed]).finally(() => {
      this.isSettled = true
      clearTimeout(deadline)
      signal.removeEventListener("abort", giveUp)
      this.begun.resolve(undefined)
      discard(input.stdin)
    })
    // Whoever never reads the result need not hear that the runtime has ended.
    this.result.catch(() => {})
  }

  get pid(): Promise<number | undefined> {
    return this.begun.promise.then((program) => program?.pid)
  }

  /**
   * Settled when the program has it. One that hasn't begun gets it when it does. Signals keep their order, also when nobody
   * waits for each: a stop that came after its continue would leave the program stopped.
   */
  readonly signal = async (signal: ProcessSignal): Promise<void> => {
    const number = checkedSignal(signal)
    if (number === Signal.SIGKILL) return this.stop(StopRequest.KILL)
    const sent = this.signaled.then(() => this.send(number))
    this.signaled = sent.catch(() => {})
    await sent
  }
  private async send(signal: number): Promise<void> {
    const program = await this.begun.promise
    if (!this.isSettled) await program?.signal(signal)
  }
  readonly kill = (): Promise<CommandResult> => {
    this.stop(StopRequest.KILL)
    return this.result
  }
  /** Only the first request counts. */
  private stop(request: StopRequest): void {
    if (this.isSettled || this.stopRequested) return
    this.stopRequested = request
    this.stopping.abort()
  }

  /** The programs of the page's options have their files then, and this one finds what the page has just written. */
  private async ready(): Promise<Started> {
    const { installed, afterFileCalls } = this.page
    const [started] = await Promise.all([afterFileCalls(), installed])
    return started
  }
  private async go(): Promise<CommandResult> {
    const { signal } = this.stopping
    const started = await unless(signal, this.ready())
    if (!started) return this.answer(null, nothingSaid())
    let streams: Streams
    try {
      streams = await this.open(started.process, this.input)
    } catch (error) {
      return this.answer(withoutPipes(error), nothingSaid())
    }
    try {
      const exit = await this.live(started.process, streams)
      return this.answer(exit, streams.results())
    } finally {
      this.wayOut.close()
      await streams.close()
    }
  }
  /** From the start to the end. Null when somebody stopped it before it began. */
  private async live(process: PageProcess, streams: Streams): Promise<ProcessExit | null> {
    let program: Program | undefined
    try {
      program = await this.start(process, streams)
    } catch (error) {
      if (!(error instanceof KernelError)) throw error
      // Only one session can have a terminal.
      if (streams.terminal !== undefined && error.errno === Errno.PERM) throw busyTerminal()
      return startFailure(error.errno)
    }
    return program ? this.lead(program, streams) : null
  }
  private async start(process: PageProcess, streams: Streams): Promise<Program | undefined> {
    const { args = [], cwd = "/", env = {}, graphics } = this.input
    const path = this.executable
    const { given: descriptors, terminal } = streams
    const { signal } = this.stopping
    try {
      const gateway = await this.wayOut.open(signal)
      const plan = { path, argv: [path].concat(args), env, cwd, descriptors, terminal, gateway }
      const program = await process.start(plan, signal, streams.mustGoOn, this.begun.resolve)
      // At once: its first question about the graphics card may be on its way.
      if (program && graphics) this.graphics.allow(graphics, program)
      return program
    } finally {
      await streams.handedOver()
    }
  }
  /** Until nobody of its tree is left. */
  private async lead(program: Program, streams: Streams): Promise<ProcessExit> {
    const { promise: stopped, resolve } = Promise.withResolvers<void>()
    const kill = (): void => {
      program.endTree(Signal.SIGKILL).catch(unlessTold)
      resolve()
    }
    const { signal } = this.stopping
    if (signal.aborted) kill()
    signal.addEventListener("abort", kill)
    if (this.input.onLeaderExit === CommandLeaderExit.STOP) program.over.then(kill, () => {})
    try {
      await streams.carry(program.left, stopped)
      return exitOf(await program.over)
    } catch (error) {
      kill()
      await program.left
      throw error
    } finally {
      signal.removeEventListener("abort", kill)
    }
  }
  private answer(exit: ProcessExit | null, { stdout, stderr }: Outputs): CommandResult {
    const { stopRequested } = this
    if (!exit) return { exit, stdout, stderr, stopRequested: stopRequested! }
    return stopRequested ? { exit, stdout, stderr, stopRequested } : { exit, stdout, stderr }
  }
}

/** What the kernel says when a table for pipes, open files or terminals is full. */
const FULL: readonly number[] = [Errno.MFILE, Errno.NFILE, Errno.NOSPC]
/** Too many commands run at once. That has one name, whichever of the kernel's tables is full. */
function withoutPipes(error: unknown): ProcessExit {
  if (error instanceof KernelError && FULL.includes(error.errno)) return startFailure(Errno.AGAIN)
  throw error
}
const silence = (): CommandOutput => ({ bytes: new Uint8Array(0), truncated: false })
const nothingSaid = (): Outputs => ({ stdout: silence(), stderr: silence() })

/** The input belongs to its command, also when that ended before it could read any. It stays locked, as one that was read does. */
function discard(stdin: CommandOptions["stdin"]): void {
  if (!(stdin instanceof ReadableStream) || stdin.locked) return
  // What its source thinks of that changes nothing here.
  stdin
    .getReader()
    .cancel()
    .catch(() => {})
}
