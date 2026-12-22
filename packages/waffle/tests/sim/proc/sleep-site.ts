import { WorkerMessageType } from "../../../browser/worker/message-types.js"
import { RestoreKind } from "../../../browser/worker/contracts.js"
import { ProcessExitKind, Signal, type ProcessExit } from "../../../proc/types.js"
import { Browser, TICKS_PER_MS, type Actor, type World } from "../simulator.ts"
import { EXIT, IDLE_MS, RESTARTS } from "./program-words.ts"
import type * as runtimePage from "./runtime-page.ts"
import type { RuntimePrograms } from "./runtime-programs.ts"
import { arrive, isFailedLoad, ScriptTrouble, type Trouble } from "./script-trouble.ts"
import { SleepCheck, SleepWitness } from "./sleep-checks.ts"
import { Transcript, type Said } from "./transcript.ts"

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
  readonly troubles: readonly Trouble[]
  readonly steps: readonly Step[]
  readonly end: End
  readonly endWhen: When
}

type PageActor = Actor<typeof runtimePage>

/** The exit status that the program is asked for at the end. */
const STATUS = 7
/** The Worker that runs the program from its start. */
const FIRST = "program#1"
const PROGRAMS = "program#"
const OWNER = "owner#"
/** Far longer than any wait here takes, retries and all. */
const DEADLINE_MS = 120_000
/** How long the scenario waits for a moment that may never come. */
const PATIENCE_MS = 200
const RELEASE_MS = 2000
/** Both ends of the channel that the page yields through, which it keeps for good. */
const KEPT_PORTS = 2

interface StartMessage {
  readonly continuation?: { readonly restore?: { readonly kind?: string } }
}

/** One page with a runtime, whose program reads its terminal and falls asleep between lines. */
export class SleepSite {
  private readonly browser: Browser
  private readonly page: PageActor
  private readonly transcript: Transcript
  /** The Workers that were told to run the program, and those of them that are to wake it. */
  private readonly told = new Set<string>()
  private readonly waking = new Set<string>()
  /** The signals under way, each with what went wrong with it. */
  private readonly signals: Promise<unknown>[] = []
  private wakes = 0
  private failures = 0
  private stopped = false
  private disposing = false

  constructor(
    private readonly world: World,
    private readonly programs: RuntimePrograms,
    private readonly scenario: Scenario,
  ) {
    const trouble = new ScriptTrouble(
      scenario.troubles,
      (client) => client.startsWith(PROGRAMS) && client !== FIRST,
    )
    this.browser = new Browser(world, {
      workerCode: (url, options) => {
        const code = programs.workers.get(options?.name ?? "")
        if (!code) throw new Error(`Nothing is known of the Worker ${options?.name} at ${url}`)
        return code
      },
      scriptFate: (client, script) => trouble.fateOf(client, script),
      workerError: (client, error) => isFailedLoad(error) || this.isLateLookup(client, error),
      workerWatch: {
        told: (client, message) => this.noteStart(client, message),
        said: (client, message) => this.noteReply(client, message),
      },
    })
    this.page = this.browser.openPage("page", programs.page)
    this.transcript = new Transcript()
  }

  async run(): Promise<void> {
    const { idleMs, restarts, steps, end, endWhen } = this.scenario
    await this.call("boot", (page) => page.boot(this.programs.module))
    const env = { [IDLE_MS]: String(idleMs), [RESTARTS]: restarts ? "1" : "0" }
    await this.call("start", (page) => page.start(env))
    const result = this.call("result", (page) => page.result()).catch((error: unknown) => error)
    await this.within("the program's start", () => this.lines((said) => said.length > 0))
    for (const step of steps) {
      await this.reach(step)
      await this.act(step.act)
    }
    await this.reach(endWhen)
    if (end === End.EXIT) await this.exit(result)
    if (end === End.KILL) await this.kill(result)
    await this.dispose(result)
  }

  private call<Result>(
    label: string,
    task: (page: typeof runtimePage) => Result,
  ): Promise<Awaited<Result>> {
    return this.world.call(this.page, label, task)
  }

  private within<T>(label: string, work: () => Promise<T>): Promise<T> {
    return this.world.within(label, DEADLINE_MS, work())
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.world.schedule("pause", ms * TICKS_PER_MS, resolve)
    })
  }

  private async act(act: Act): Promise<void> {
    if (act === Act.TYPE) return this.type(this.transcript.nextWord())
    if (act === Act.ARRIVE) return arrive(this.browser.heldScripts())
    if (act === Act.SIGNAL) return this.signal(Signal.SIGUSR1)
    if (act === Act.CONTINUE) return this.signal(Signal.SIGCONT)
    this.witness(SleepWitness.STOPPED_WAKING, SleepWitness.STOPPED_STUCK)
    this.signal(Signal.SIGSTOP)
  }

  private async type(line: string): Promise<void> {
    this.transcript.typed.push(line)
    const text = `${line}\n`
    const taken = await this.call("type", (page) => page.type(text))
    if (taken !== text.length) throw new Error("The terminal took only part of a line")
  }

  /** Send it and go on: whatever the user does next may overtake the answer. */
  private signal(number: number): void {
    if (number === Signal.SIGUSR1) this.transcript.signalSent()
    if (number === Signal.SIGSTOP) this.stopped = true
    if (number === Signal.SIGCONT) this.stopped = false
    const answered = this.call("signal", (page) => page.signal(number))
    this.signals.push(answered.catch((error: unknown) => error))
  }

  /** While the program runs, or sleeps, every signal for it finds it. */
  private async signalsAnswered(): Promise<void> {
    const answers = await this.within("the answers to signals", () => Promise.all(this.signals))
    const refused = answers.filter((error) => error !== undefined)
    const detail = refused.map(String).join("; ")
    this.world.always(SleepCheck.SIGNALS, refused.length === 0, "a signal was refused", detail)
  }

  /** Nothing that was sent before may be lost, wherever the program is now. */
  private async exit(result: Promise<unknown>): Promise<void> {
    if (this.stopped) this.signal(Signal.SIGCONT)
    this.releaseScripts()
    await this.signalsAnswered()
    if (this.transcript.sent > 0)
      await this.within("the program's signals", () => this.handled((count) => count > 0))
    await this.type(EXIT + String(STATUS))
    const ended = await this.within("the program's end", () => result)
    this.expectEnd(ended, ProcessExitKind.EXITED, STATUS)
    await this.within("the program's output", () =>
      this.lines((said) => said.length > this.transcript.typed.length),
    )
    if (this.wakes > 0 && this.failures > 0) this.world.sometimes(SleepWitness.WOKE_AFTER_FAILURE)
  }

  private async kill(result: Promise<unknown>): Promise<void> {
    this.witness(SleepWitness.KILLED_WAKING, SleepWitness.KILLED_STUCK)
    this.signal(Signal.SIGKILL)
    const ended = await this.within("the program's death", () => result)
    this.expectEnd(ended, ProcessExitKind.SIGNALED, Signal.SIGKILL)
  }

  private expectEnd(ended: unknown, kind: string, code: number): void {
    const exit = ended as Partial<ProcessExit> & { readonly code?: number }
    const holds = exit.kind === kind && exit.code === code
    this.world.always(
      SleepCheck.END,
      holds,
      "the program ended otherwise",
      ended instanceof Error ? String(ended.stack) : JSON.stringify(ended),
    )
  }

  private async dispose(result: Promise<unknown>): Promise<void> {
    this.witness(SleepWitness.DISPOSED_WAKING, SleepWitness.DISPOSED_STUCK)
    this.disposing = true
    const disposal = this.call("dispose", (page) => page.dispose()).then(
      () => undefined,
      (error: unknown) => error as Error,
    )
    const failure = await this.within("the disposal", () => disposal)
    this.world.always(
      SleepCheck.DISPOSAL,
      failure === undefined,
      failure ? `${failure.name}: ${failure.message}` : "",
      failure && Bun.inspect(failure),
    )
    await this.within("the result of a disposed program", () => result)
    await this.within("the answers to signals", () => Promise.all(this.signals))
    await this.said()
    await this.checkNothingLeft()
  }

  private async checkNothingLeft(): Promise<void> {
    // The browser may still be on its way to stop a Worker that the page let go.
    await this.pause(100)
    const memory = await this.call("held memory", (page) => page.heldMemory())
    const workers = this.browser.workersOf(this.page as Actor).filter(({ alive }) => alive)
    const { timers, waiters, ...held } = this.world.resources(this.page as Actor)
    const ports = held.ports - KEPT_PORTS
    const holds = workers.length + memory.length + ports + timers + waiters === 0
    const left = { workers: workers.map(({ name }) => name), memory, ports, timers, waiters }
    this.world.always(SleepCheck.CLEAN, holds, "something is left", JSON.stringify(left))
  }

  /** Read what the program said so far, and check it against what it was asked. */
  private async said(): Promise<Said> {
    const { said, violation } = this.transcript.read(
      await this.call("shown", (page) => page.shown()),
    )
    const wrong = (check: string) => (violation?.check === check ? violation.cause : undefined)
    for (const check of [SleepCheck.LINES, SleepCheck.SIGNALS])
      this.world.always(check, wrong(check) === undefined, wrong(check) ?? "", violation?.detail)
    return said
  }

  private async lines(enough: (lines: readonly string[]) => boolean): Promise<void> {
    while (!enough((await this.said()).lines)) await this.pause(5)
  }

  private async handled(enough: (count: number) => boolean): Promise<void> {
    while (!enough((await this.said()).signals)) await this.pause(5)
  }

  private async reach({ moment, ms }: When): Promise<void> {
    for (let waited = 0; waited < PATIENCE_MS && !this.reached(moment); waited++)
      await this.pause(1)
    if (ms > 0) await this.pause(ms)
  }

  private reached(moment: Moment): boolean {
    if (moment === Moment.NOW) return true
    if (moment === Moment.STUCK) return this.isStuck()
    if (moment === Moment.WAKING) return this.wakingWorker() !== undefined
    return Array.from(this.told).every((client) => !this.isAlive(client))
  }

  private isAlive(client: string): boolean {
    return this.browser
      .workersOf(this.page as Actor)
      .some(({ name, alive }) => alive && name === client)
  }

  private wakingWorker(): string | undefined {
    return Array.from(this.waking).find((client) => this.isAlive(client))
  }

  private isStuck(): boolean {
    const client = this.wakingWorker()
    return this.browser.heldScripts().some((script) => script.client === client)
  }

  /** Scripts that were only slow arrive now, and any that a later Worker asks for. */
  private releaseScripts(): void {
    if (!this.page.alive) return
    arrive(this.browser.heldScripts())
    this.world.schedule("release", RELEASE_MS * TICKS_PER_MS, () => this.releaseScripts())
  }

  /**
   * A known fault without harm. A runtime that is disposed while its program sleeps forgets the
   * process before it tells the owner of the end. The owner then looks for the process once more
   * and fails, but it is about to be stopped anyway.
   */
  private isLateLookup(client: string, error: unknown): boolean {
    if (!this.disposing || !client.startsWith(OWNER) || !(error instanceof Error)) return false
    return error.name === "ProcessError" && error.message === "process incarnation was collected"
  }

  private witness(waking: string, stuck: string): void {
    if (this.wakingWorker() === undefined) return
    this.world.sometimes(waking)
    if (this.isStuck()) this.world.sometimes(stuck)
  }

  private noteStart(client: string, message: unknown): void {
    if (!client.startsWith(PROGRAMS)) return
    const data = (Array.isArray(message) ? message[0] : message) as StartMessage & object
    if ("type" in data) return
    this.told.add(client)
    if (data.continuation?.restore?.kind === RestoreKind.SLEEP) this.waking.add(client)
  }

  private noteReply(client: string, message: unknown): void {
    if (!client.startsWith(PROGRAMS)) return
    const { type } = message as { readonly type?: string }
    if (type === WorkerMessageType.SLEEP_EXITED) {
      this.world.sometimes(this.wakes > 0 ? SleepWitness.SLEPT_AGAIN : SleepWitness.SLEPT)
    }
    if (type === WorkerMessageType.WAKE_FAILED) this.failures += 1
    if (type !== WorkerMessageType.WAKE_READY) return
    this.waking.delete(client)
    this.wakes += 1
    this.world.sometimes(SleepWitness.WOKE)
  }
}
