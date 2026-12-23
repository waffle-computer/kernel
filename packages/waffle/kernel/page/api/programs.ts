/** Programs that the page starts. Each command is one child of the page's process, with what that one starts in turn. */
import type { Runtime } from "../../../runtime.ts"
import { snapshotCommand } from "../../../proc/command-options.ts"
import type { CommandOptions, CommandResult, RunningCommand } from "../../../proc/start-command.ts"
import {
  checkedSignal,
  CommandLeaderExit,
  CommandPrograms,
  type ProcessExit,
  type ProcessSignal,
  Signal,
} from "../../../proc/types.ts"
import { exitOf, startFailure } from "../own/exits.ts"
import { KernelError, type PageProcess, type Program } from "../own/process.ts"
import { NotBuiltYet, refuse } from "./not-built.ts"
import type { Page } from "./page.ts"
import type { OpenStreams, Streams } from "./streams.ts"

export type ProgramsApi = Pick<Runtime, "run" | "spawn">

const StopRequest = { KILL: "kill", DEADLINE: "deadline" } as const
type StopRequest = (typeof StopRequest)[keyof typeof StopRequest]
interface Running extends Program {
  readonly process: PageProcess
}

export function programsOf(page: Page, open: OpenStreams): ProgramsApi {
  const spawn: ProgramsApi["spawn"] = (executable, args = [], options = {}) => {
    page.ending.mustGoOn()
    const input = snapshotCommand(executable, { ...options, args, filesystem: "runtime-root" })
    refuse(input, ["graphics", "audio", "media"])
    if (input.terminal) throw new NotBuiltYet("option terminal")
    if (input.programs !== CommandPrograms.BYTE_BACKED) throw new NotBuiltYet("option programs")
    return new Command(page, open, executable, input)
  }
  return { spawn, run: async (...given) => spawn(...given).result }
}

class Command implements RunningCommand {
  readonly result: Promise<CommandResult>
  private running: Promise<Running> | undefined
  private stopRequested: StopRequest | undefined
  private isSettled = false

  constructor(
    private readonly page: Page,
    private readonly open: OpenStreams,
    private readonly executable: string,
    private readonly input: CommandOptions,
  ) {
    const { deadlineMs } = input
    const deadline =
      deadlineMs === undefined
        ? undefined
        : setTimeout(() => this.stop(StopRequest.DEADLINE), deadlineMs)
    const { promise: disposed, reject } = Promise.withResolvers<never>()
    const giveUp = (): void => reject(new Error("Runtime was disposed while running a command"))
    const { signal } = page.ending
    signal.addEventListener("abort", giveUp)
    this.result = Promise.race([this.go(), disposed]).finally(() => {
      this.isSettled = true
      clearTimeout(deadline)
      signal.removeEventListener("abort", giveUp)
    })
  }

  readonly signal = async (signal: ProcessSignal): Promise<void> => {
    const number = checkedSignal(signal)
    if (number === Signal.SIGKILL) return this.stop(StopRequest.KILL)
    await this.send(number)
  }
  readonly kill = (): Promise<CommandResult> => {
    this.stop(StopRequest.KILL)
    return this.result
  }
  private stop(request: StopRequest): void {
    if (this.isSettled || this.stopRequested) return
    this.stopRequested = request
    void this.end()
  }
  /** Kills all that is left of it, and is settled when nothing is. */
  private async end(): Promise<void> {
    const running = await this.running?.catch(() => undefined)
    await running?.process.endGroup(running.pid).catch(() => {})
  }
  /** To the program and all that it has started, but for those that made a group of their own. A program that didn't start gets none. */
  private async send(signal: number): Promise<void> {
    if (this.isSettled) return
    const running = await this.running?.catch(() => undefined)
    await running?.process.signalGroup(running.pid, signal).catch(() => {})
  }

  private async go(): Promise<CommandResult> {
    const { process } = await this.page.started
    const streams = await this.open(process, this.input)
    try {
      return this.answer(await this.live(process, streams), streams)
    } finally {
      await streams.close()
    }
  }
  /** From the start to the end. Null when somebody stopped it before that. */
  private async live(process: PageProcess, streams: Streams): Promise<ProcessExit | null> {
    if (this.stopRequested) return null
    this.running = this.start(process, streams)
    try {
      const { over } = await this.running
      if (this.input.onLeaderExit === CommandLeaderExit.STOP)
        void over.then(() => this.end())
      await streams.carry(over)
      return exitOf(await over)
    } catch (error) {
      if (error instanceof KernelError) return startFailure(error.errno)
      await this.end()
      throw error
    }
  }
  private async start(process: PageProcess, streams: Streams): Promise<Running> {
    const { args = [], cwd = "/", env = {} } = this.input
    const path = this.executable
    const argv = [path].concat(args)
    try {
      const program = await process.start({ path, argv, env, cwd, descriptors: streams.given })
      return { process, pid: program.pid, over: program.over }
    } finally {
      await streams.handedOver()
    }
  }
  private answer(exit: ProcessExit | null, streams: Streams): CommandResult {
    const { stopRequested } = this
    const { stdout, stderr } = streams.results()
    if (!exit) return { exit, stdout, stderr, stopRequested: stopRequested! }
    return stopRequested ? { exit, stdout, stderr, stopRequested } : { exit, stdout, stderr }
  }
}
