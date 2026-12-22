import type { Actor, Browser, World } from "../simulator.ts"
import { Clock, type PageActor } from "./clock.ts"

/** What holds at the end of any runtime, whatever its programs did. */
export const EndCheck = {
  DISPOSAL: "runtime.disposal-succeeds",
  /** Nothing that a suite does is an error, so the runtime reports none. */
  QUIET: "runtime.reports-no-error",
  /** No Worker, port, timer, wait or shared memory outlives the runtime. */
  CLEAN: "runtime.leaves-nothing-behind",
} as const

/** Both ends of the channel that the page yields through, which it keeps for good. */
const KEPT_PORTS = 2
/** The browser may still be on its way to stop a Worker that the page let go. */
const STOP_MS = 100

/** Disposes the runtime of a page, and checks that nothing of it is left. */
export class RuntimeEnd {
  constructor(
    private readonly world: World,
    private readonly browser: Browser,
    private readonly page: PageActor,
  ) {}

  async dispose(): Promise<void> {
    const disposal = this.world
      .call(this.page, "dispose", (page) => page.dispose())
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      )
    const failure = await new Clock(this.world).within("the disposal", () => disposal)
    this.world.always(
      EndCheck.DISPOSAL,
      failure === undefined,
      failure ? `${failure.name}: ${failure.message}` : "",
      failure && Bun.inspect(failure),
    )
  }

  async checkReports(isKnown: (report: string) => boolean = () => false): Promise<void> {
    const reports = await this.world.call(this.page, "reported", (page) => page.reported())
    const unknown = reports.filter((report) => !isKnown(report))
    this.world.always(
      EndCheck.QUIET,
      unknown.length === 0,
      "the runtime reported an error",
      unknown.join("\n"),
    )
  }

  async checkNothingLeft(): Promise<void> {
    await new Clock(this.world).pause(STOP_MS)
    const page = this.page as Actor
    const memory = await this.world.call(this.page, "held memory", (at) => at.heldMemory())
    const workers = this.browser.workersOf(page).filter(({ alive }) => alive)
    const { timers, waiters, ...held } = this.world.resources(page)
    const ports = held.ports - KEPT_PORTS
    const holds = workers.length + memory.length + ports + timers + waiters === 0
    const left = { workers: workers.map(({ name }) => name), memory, ports, timers, waiters }
    this.world.always(EndCheck.CLEAN, holds, "something is left", JSON.stringify(left))
  }
}
