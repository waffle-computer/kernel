import type { ProcessExit } from "../../../proc/types.js"
import { Signal } from "../../../proc/types.js"
import type { World } from "../simulator.ts"
import { Clock, type PageActor } from "./clock.ts"
import type * as runtimePage from "./runtime-page.ts"
import { SleepCheck } from "./sleep-checks.ts"
import { Transcript, type Said } from "./transcript.ts"

/** How often somebody looks at a terminal. */
const GLANCE_MS = 5

/** Whoever sits at the terminal of one program, and checks what it answers. */
export class ProgramUser {
  /** How the program ended, or what went wrong with it. */
  readonly result: Promise<ProcessExit | null | Error>
  stopped = false
  private readonly transcript = new Transcript()
  /** The signals under way, each with what went wrong with it. */
  private readonly signals: Promise<unknown>[] = []

  private constructor(
    private readonly world: World,
    private readonly page: PageActor,
    private readonly name: string,
  ) {
    this.result = this.call("result", (at) => at.result(name)).catch((error: Error) => error)
  }

  /** Run the program, and wait for its first words. */
  static async start(
    world: World,
    page: PageActor,
    name: string,
    env: Record<string, string>,
  ): Promise<ProgramUser> {
    await world.call(page, "start", (at) => at.start(name, env))
    const user = new ProgramUser(world, page, name)
    await user.answered("the program's start")
    return user
  }

  get sent(): number {
    return this.transcript.sent
  }

  typeWord(): Promise<void> {
    return this.type(this.transcript.nextWord())
  }

  async type(line: string): Promise<void> {
    this.transcript.typed.push(line)
    const text = `${line}\n`
    const taken = await this.call("type", (page) => page.type(this.name, text))
    if (taken !== text.length) throw new Error("The terminal took only part of a line")
  }

  /** Send it and go on: whatever the user does next may overtake the answer. */
  signal(number: number): void {
    if (number === Signal.SIGUSR1) this.transcript.signalSent()
    if (number === Signal.SIGSTOP) this.stopped = true
    if (number === Signal.SIGCONT) this.stopped = false
    const answered = this.call("signal", (page) => page.signal(this.name, number))
    this.signals.push(answered.catch((error: unknown) => error))
  }

  /** What went wrong with the signals sent so far. */
  async refusals(): Promise<readonly unknown[]> {
    const answers = await this.clock.within("the answers to signals", () =>
      Promise.all(this.signals),
    )
    return answers.filter((error) => error !== undefined)
  }

  /** The program has answered every line. */
  answered(label: string): Promise<void> {
    return this.until(label, ({ lines }) => lines.length > this.transcript.typed.length)
  }

  handledSignals(): Promise<void> {
    return this.until("the program's signals", ({ signals }) => signals > 0)
  }

  /** Read what the program said so far, and check it against what it was asked. */
  async said(): Promise<Said> {
    const shown = await this.call("shown", (page) => page.shown(this.name))
    const { said, violation } = this.transcript.read(shown)
    const wrong = (check: string) => (violation?.check === check ? violation.cause : undefined)
    for (const check of [SleepCheck.LINES, SleepCheck.SIGNALS])
      this.world.always(check, wrong(check) === undefined, wrong(check) ?? "", violation?.detail)
    return said
  }

  private get clock(): Clock {
    return new Clock(this.world)
  }

  private until(label: string, enough: (said: Said) => boolean): Promise<void> {
    return this.clock.within(label, async () => {
      while (!enough(await this.said())) await this.clock.pause(GLANCE_MS)
    })
  }

  private call<Result>(
    label: string,
    task: (page: typeof runtimePage) => Result,
  ): Promise<Awaited<Result>> {
    return this.world.call(this.page, label, task)
  }
}
