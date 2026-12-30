/** A page of the new kernel that does what a test asks for: `boot`, `sh`, `check` and many more. */
import type { SystemOptions } from "../../../../../lab/combined/page.ts"
import { type PageOptions, SILENT, TestPage } from "./page.ts"
import { Site } from "./sites.ts"
import { answerOf, type TestRun, type Work } from "./test-run.ts"

/** The page has one function for everything. */
const GLOBAL = "lab"

export type BootOptions = Omit<Partial<SystemOptions>, "host"> & { readonly host?: object }
/** What a script did in the page. */
export interface Ended {
  readonly out: string
  readonly err: string
  readonly status: number
  readonly ms: number
}
type Options = Omit<PageOptions, "ready"> & { readonly site?: Site }

export class KernelPage {
  private booted: BootOptions = {}
  private constructor(
    private readonly run: TestRun,
    readonly tab: TestPage,
  ) {}
  static async open(
    run: TestRun,
    { site = Site.New, ...options }: Options = {},
  ): Promise<KernelPage> {
    return new KernelPage(run, await TestPage.open(run, site, { ...options, ready: GLOBAL }))
  }
  /** One more tab of the same site, without a system yet. */
  async another(): Promise<KernelPage> {
    return new KernelPage(this.run, await this.tab.another())
  }
  call<T>(op: string, ...args: readonly unknown[]): Promise<T> {
    const work = ([name, what, rest]: [string, string, unknown[]]) =>
      (globalThis as unknown as Record<string, (...args: unknown[]) => T>)[name]!(what, ...rest)
    return this.tab.evaluate(work as (argument: never) => T, [GLOBAL, op, args])
  }
  sh = (script: string, options: object = {}): Promise<Ended> => this.call("sh", script, options)
  /** A new system. All programs are installed already, so it has to load no others. */
  async boot(options: BootOptions = {}): Promise<number> {
    this.booted = options
    return this.call("boot", { guests: [], ...options })
  }
  /** The same on a fresh page, also when the old one hangs. */
  async again(options: BootOptions = this.booted): Promise<void> {
    await this.tab.reload()
    await this.boot(options)
  }
  /** Where everything is, for a case that hangs. */
  async describe(): Promise<string> {
    const asked = ["whereabouts", "describe"].map((op) => answerOf(this.call<string>(op)))
    const said = (await Promise.all(asked)).filter((answer) => answer !== undefined)
    return said.length > 0 ? said.join("\n") : SILENT
  }
  /** The same for a case that has noticed itself that it hangs. */
  describeAll = async (): Promise<string> => `${await this.describe()}\n${await this.run.threads()}`
  /** One case. When it hangs, the next one gets a fresh page. */
  async test(name: string, work: Work, limitMs: number): Promise<boolean> {
    const describe = (): Promise<string> => this.describe()
    const recover = (): Promise<void> => this.again()
    return this.run.test(name, work, { limitMs, describe, recover })
  }
  /** What is wrong with the kernel's tables and its files. */
  async audit(name: string): Promise<void> {
    const wrong = await this.call<readonly string[]>("pageAudit")
    if (wrong.length > 0) await this.run.test(name, async () => wrong.join("\n"))
  }
}
