import { ProcessExitKind, Signal, type ProcessExit } from "../../../proc/types.js"
import { Browser, TICKS_PER_MS, type Actor, type World } from "../simulator.ts"
import { Clock, type PageActor } from "./clock.ts"
import { ProgramUser } from "./program-user.ts"
import { EXIT, IDLE_MS, OTHER, RESTARTS } from "./program-words.ts"
import { RuntimeEnd } from "./runtime-end.ts"
import type { RuntimePrograms } from "./runtime-programs.ts"
import { arrive, isFailedLoad, ScriptTrouble, type Trouble } from "./script-trouble.ts"
import { SleepCheck, SleepWitness } from "./sleep-checks.ts"
import { WakeWatch } from "./wake-watch.ts"

/** What the program's user does to it. */
export const Act = {
  TYPE: "type",
  SIGNAL: "signal",
  STOP: "stop",
  CONTINUE: "continue",
  /** Every script that is still on its way arrives. */
  ARRIVE: "arrive",
} as const
export type Act = (typeof Act)[keyof typeof Act]

/** When it happens. */
export const Moment = {
  /** At once. */
  NOW: "now",
  /** Once the program has no Worker, or stays awake. */
  ASLEEP: "asleep",
  /** Once a Worker is told to wake the program. */
  WAKING: "waking",
  /** Once a Worker waits for a script that does not come. */
  STUCK: "stuck",
} as const
export type Moment = (typeof Moment)[keyof typeof Moment]

export interface When {
  readonly moment: Moment
  /** And so much later. */
  readonly ms: number
}

export interface Step extends When {
  readonly act: Act
}

export const End = { EXIT: "exit", KILL: "kill", DISPOSE: "dispose" } as const
export type End = (typeof End)[keyof typeof End]

export interface Scenario {
  readonly idleMs: number
  /** Whether a read goes on after a signal. */
  readonly restarts: boolean
  /** Whether a second program runs, at a terminal of its own, that nobody disturbs. */
  readonly other: boolean
  readonly troubles: readonly Trouble[]
  readonly steps: readonly Step[]
  readonly end: End
  readonly endWhen: When
}

const Program = { MAIN: "main", OTHER: "other" } as const

/** The exit status that the program is asked for at the end. */
const STATUS = 7
/** The Workers that run the two programs from their start. They get their scripts at once. */
const FIRST = new Set(["program#1", "program#2"])
const OWNER = "owner#"
/** How long the scenario waits for a moment that may never come. */
const PATIENCE_MS = 200
const RELEASE_MS = 2000
/**
 * A known fault. A runtime that is disposed while its program sleeps forgets the process before it
 * tells the owner of the end. The owner then looks for the process once more and fails, and the
 * page may report that. The owner is about to be stopped anyway, so nothing else goes wrong.
 */
const LATE_LOOKUP = "ProcessError: process incarnation was collected"

/** One page with a runtime, whose program reads its terminal and falls asleep between lines. */
export class SleepSite {
  private readonly browser: Browser
  private readonly page: PageActor
  private readonly clock: Clock
  private readonly watch: WakeWatch
  private disposing = false

  constructor(
    private readonly world: World,
    private readonly programs: RuntimePrograms,
    private readonly scenario: Scenario,
  ) {
    this.clock = new Clock(world)
    this.watch = new WakeWatch(
      world,
      () => this.browser,
      () => this.page as Actor,
    )
    const trouble = new ScriptTrouble(
      scenario.troubles,
      (client) => client.startsWith("program#") && !FIRST.has(client),
    )
    this.browser = new Browser(world, {
      workerCode: (url, options) => {
        const code = programs.workers.get(options?.name ?? "")
        if (!code) throw new Error(`Nothing is known of the Worker ${options?.name} at ${url}`)
        return code
      },
      scriptFate: (client, script) => trouble.fateOf(client, script),
      workerError: (client, error) => this.isExpected(client, error),
      workerWatch: {
        told: (client, message) => this.watch.noteStart(client, message),
        said: (client, message) => this.watch.noteReply(client, message),
      },
    })
    this.page = this.browser.openPage("page", programs.page)
  }

  async run(): Promise<void> {
    const { steps, end, endWhen } = this.scenario
    await this.world.call(this.page, "boot", (page) => page.boot(this.programs.module))
    const user = await this.start(Program.MAIN)
    const other = this.scenario.other ? await this.start(Program.OTHER) : undefined
    for (const step of steps) {
      await this.reach(step)
      await this.act(user, step.act)
    }
    await this.reach(endWhen)
    if (end === End.EXIT) await this.exit(user)
    if (end === End.KILL) await this.kill(user)
    if (other && end !== End.DISPOSE) await this.askOther(other)
    await this.dispose(other ? [user, other] : [user])
  }

  private start(name: string): Promise<ProgramUser> {
    const { idleMs, restarts } = this.scenario
    const env: Record<string, string> = {
      [IDLE_MS]: String(idleMs),
      [RESTARTS]: restarts ? "1" : "0",
    }
    if (name === Program.OTHER) env[OTHER] = "1"
    return ProgramUser.start(this.world, this.page, name, env)
  }

  private async act(user: ProgramUser, act: Act): Promise<void> {
    if (act === Act.TYPE) return user.typeWord()
    if (act === Act.ARRIVE) return arrive(this.browser.heldScripts())
    if (act === Act.SIGNAL) return user.signal(Signal.SIGUSR1)
    if (act === Act.CONTINUE) return user.signal(Signal.SIGCONT)
    this.watch.witness(SleepWitness.STOPPED_WAKING, SleepWitness.STOPPED_STUCK)
    user.signal(Signal.SIGSTOP)
  }

  /** Nothing that was sent before may be lost, wherever the program is now. */
  private async exit(user: ProgramUser): Promise<void> {
    if (user.stopped) user.signal(Signal.SIGCONT)
    this.releaseScripts()
    // While the program runs, or sleeps, every signal for it finds it.
    const refused = await user.refusals()
    const detail = refused.map(String).join("; ")
    this.world.always(SleepCheck.SIGNALS, refused.length === 0, "a signal was refused", detail)
    if (user.sent > 0) await user.handledSignals()
    await user.type(EXIT + String(STATUS))
    const ended = await this.clock.within("the program's end", () => user.result)
    this.expectEnd(ended, ProcessExitKind.EXITED, STATUS)
    await user.answered("the program's output")
  }

  private async kill(user: ProgramUser): Promise<void> {
    this.watch.witness(SleepWitness.KILLED_WAKING, SleepWitness.KILLED_STUCK)
    user.signal(Signal.SIGKILL)
    const ended = await this.clock.within("the program's death", () => user.result)
    this.expectEnd(ended, ProcessExitKind.SIGNALED, Signal.SIGKILL)
  }

  private expectEnd(ended: ProcessExit | null | Error, kind: string, code: number): void {
    const holds = !(ended instanceof Error) && ended?.kind === kind && ended.code === code
    this.world.always(
      SleepCheck.END,
      holds,
      "the program ended otherwise",
      ended instanceof Error ? String(ended.stack) : JSON.stringify(ended),
    )
  }

  /** Whatever happened to the first program, the other one still wakes and answers. */
  private async askOther(other: ProgramUser): Promise<void> {
    this.releaseScripts()
    await other.typeWord()
    await other.answered("the other program's answer")
  }

  private async dispose(users: readonly ProgramUser[]): Promise<void> {
    this.watch.witness(SleepWitness.DISPOSED_WAKING, SleepWitness.DISPOSED_STUCK)
    this.disposing = true
    const end = new RuntimeEnd(this.world, this.browser, this.page)
    await end.dispose()
    for (const user of users) {
      await this.clock.within("the result of a disposed program", () => user.result)
      await user.refusals()
      await user.said()
    }
    await end.checkReports((report) => report.includes(LATE_LOOKUP))
    await end.checkNothingLeft()
  }

  private async reach({ moment, ms }: When): Promise<void> {
    for (let waited = 0; waited < PATIENCE_MS && !this.reached(moment); waited++)
      await this.clock.pause(1)
    if (ms > 0) await this.clock.pause(ms)
  }

  private reached(moment: Moment): boolean {
    if (moment === Moment.NOW) return true
    if (moment === Moment.STUCK) return this.watch.isStuck
    if (moment === Moment.WAKING) return this.watch.isWaking
    return this.watch.asleep
  }

  /** Scripts that were only slow arrive now, and any that a later Worker asks for. */
  private releaseScripts(): void {
    if (!this.page.alive) return
    arrive(this.browser.heldScripts())
    this.world.schedule("release", RELEASE_MS * TICKS_PER_MS, () => this.releaseScripts())
  }

  private isExpected(client: string, error: unknown): boolean {
    if (!isFailedLoad(error)) return this.isLateLookup(client, error)
    this.watch.noteError(client)
    return true
  }

  private isLateLookup(client: string, error: unknown): boolean {
    return this.disposing && client.startsWith(OWNER) && String(error) === LATE_LOOKUP
  }
}
