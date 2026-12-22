import { ProcessExitKind, Signal, type ProcessExit } from "../../../proc/types.js"
import { Browser, fc, type World } from "../simulator.ts"
import { Clock, type PageActor } from "./clock.ts"
import { BrokenPromise, type CommandModel } from "./command-model.ts"
import { RuntimeEnd } from "./runtime-end.ts"
import type { RuntimePrograms } from "./runtime-programs.ts"

/** Every one of them ends a process that does not catch it. */
export const fatalSignals = [Signal.SIGKILL, Signal.SIGKILL, Signal.SIGTERM, Signal.SIGHUP] as const

/** What the user does to a command from outside. */
export interface Interference {
  /** A signal for the whole command, so long after its start. */
  readonly signal: { readonly ms: number; readonly number: number } | undefined
  /** So long after that the page disposes the runtime, whatever still runs. */
  readonly disposeAfterMs: number | undefined
}

/** Most commands are left alone. */
export const interference: fc.Arbitrary<Interference> = fc.record({
  signal: fc.option(
    fc.record({
      ms: fc.constantFrom(0, 10, 50, 200),
      number: fc.constantFrom(...fatalSignals),
    }),
    { nil: undefined, freq: 2 },
  ),
  disposeAfterMs: fc.option(fc.constantFrom(0, 5, 20, 60, 200), { nil: undefined, freq: 3 }),
})

export interface CommandChecks {
  /** The command ends as told, and after the last of its processes. */
  readonly END: string
}

export interface CommandWitness {
  readonly ENDED_BY_SIGNAL: string
  readonly DISPOSED_RUNNING: string
}

/** The name under which the page keeps the command. */
const COMMAND = "command"
/** What a process wrote before the command ended is on the terminal by then. */
const SETTLE_MS = 50
/** Longer than any process pauses: one that still ran would have said more. */
const SILENCE_MS = 2000

/** One page with a runtime, which runs one command of several processes. */
export class CommandSite {
  private readonly browser: Browser
  private readonly page: PageActor
  private readonly clock: Clock
  private linesRead = 0

  constructor(
    private readonly world: World,
    private readonly programs: RuntimePrograms,
    private readonly model: CommandModel,
    private readonly checks: CommandChecks & Readonly<Record<string, string>>,
    private readonly witness: CommandWitness,
  ) {
    this.clock = new Clock(world)
    this.browser = new Browser(world, {
      workerCode: (url, options) => {
        const code = programs.workers.get(options?.name ?? "")
        if (!code) throw new Error(`Nothing is known of the Worker ${options?.name} at ${url}`)
        return code
      },
    })
    this.page = this.browser.openPage("page", programs.page)
  }

  /** Start the command with `env`, and see it to its end or to the end of the runtime. */
  async run(env: Record<string, string>, { signal, disposeAfterMs }: Interference): Promise<void> {
    await this.world.call(this.page, "boot", (page) => page.boot(this.programs.module))
    await this.world.call(this.page, "start", (page) => page.start(COMMAND, env))
    const ended = this.world
      .call(this.page, "result", (page) => page.result(COMMAND))
      .catch((error: Error) => error)
    const answer = signal && (await this.signalAfter(signal.ms, signal.number))
    if (disposeAfterMs === undefined) await this.awaitEnd(ended)
    else await this.clock.pause(disposeAfterMs)
    await this.dispose(ended)
    await this.clock.within("the answer to a signal", () => Promise.resolve(answer?.settled))
  }

  /** Wraps the answer, which nobody waits for before the command ends. */
  private async signalAfter(ms: number, signal: number): Promise<{ settled: Promise<unknown> }> {
    await this.clock.pause(ms)
    this.model.signalled(signal)
    const answer = this.world.call(this.page, "signal", (page) => page.signal(COMMAND, signal))
    return { settled: answer.catch((error: unknown) => error) }
  }

  private async awaitEnd(ended: Promise<ProcessExit | null | Error>): Promise<void> {
    const exit = await this.clock.within("the command's end", () => ended)
    await this.clock.pause(SETTLE_MS)
    await this.readTerminal()
    this.check(() => this.model.end(exit), JSON.stringify(exit))
    if (!(exit instanceof Error) && exit?.kind === ProcessExitKind.SIGNALED)
      this.world.sometimes(this.witness.ENDED_BY_SIGNAL)
    const { linesRead } = this
    await this.clock.pause(SILENCE_MS)
    await this.readTerminal()
    const isSilent = this.linesRead === linesRead
    this.world.always(this.checks.END, isSilent, "a process ran on after the command")
  }

  private async readTerminal(): Promise<void> {
    const shown = await this.world.call(this.page, "shown", (page) => page.shown(COMMAND))
    const lines = shown.split("\n").slice(0, -1)
    this.check(() => {
      for (const line of lines.slice(this.linesRead)) this.model.read(JSON.parse(line.trim()))
    }, shown)
    this.linesRead = lines.length
  }

  /** Report a promise that `read` finds broken, and that all the others hold. */
  private check(read: () => void, detail: string): void {
    const broken = brokenPromiseOf(read)
    for (const check of Object.values(this.checks))
      this.world.always(check, broken?.check !== check, broken?.message ?? "", detail)
  }

  private async dispose(ended: Promise<unknown>): Promise<void> {
    await this.readTerminal()
    if (this.model.hasRunning) this.world.sometimes(this.witness.DISPOSED_RUNNING)
    const end = new RuntimeEnd(this.world, this.browser, this.page)
    await end.dispose()
    await this.clock.within("the result of a disposed command", () => ended)
    await this.readTerminal()
    await end.checkReports()
    await end.checkNothingLeft()
  }
}

function brokenPromiseOf(read: () => void): BrokenPromise | undefined {
  try {
    read()
    return undefined
  } catch (error) {
    if (error instanceof BrokenPromise) return error
    throw error
  }
}
