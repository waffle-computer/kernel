/** Several tabs of one browser that share a workspace, and what a case does with them. */
import type { Page } from "playwright"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { Engine, isPlaywright, type PlaywrightEngine } from "./names.ts"
import { processesOf } from "./folder.ts"
import { TestPage } from "./page.ts"
import { Site } from "./sites.ts"
import type { TestRun } from "./test-run.ts"

const GLOBAL = "tabs"
const HANG_MS = 30_000
const STATE_MS = 2000
/** A program that goes on saves many records in this time. */
const MORE_MS = 10_000
const LOOK_MS = 20

/** The processes that run pages. */
const PAGE_PROCESS: Readonly<Record<PlaywrightEngine, RegExp>> = {
  [Engine.Chromium]: /--type=renderer/,
  [Engine.Firefox]: /-contentproc.*\btab\b/,
  [Engine.WebKit]: /WebProcess/,
}
const NETWORK_PROCESS = /NetworkProcess/

interface Shell {
  readonly out: string
  readonly err: string
  readonly status: number
}
export interface State {
  readonly state: string
  /** What happened to its programs, for whoever comes back to it. */
  readonly story: readonly string[]
}
export interface Tab {
  readonly page: Page
  call<T>(op: string, ...args: readonly unknown[]): Promise<T>
}
export type OpenOptions = {
  /** That page opens the tab, which may then close itself. */
  readonly opener?: Page
  readonly checkpointAt?: number
  readonly keepsWhenHidden?: boolean
  /** Where its Workers come from. */
  readonly sources?: { readonly disk: string }
}

type Asked = [name: string, op: string, args: unknown[]]
export class Tabs {
  private wrong: string[] = []
  private constructor(
    private readonly tab: TestPage,
    readonly engine: PlaywrightEngine,
  ) {}
  static async open(run: TestRun): Promise<Tabs> {
    const { engine } = run.plan
    if (!isPlaywright(engine)) throw new Error(`${engine} has no tabs`)
    // With a process kept ready for the next tab, nobody can tell which process a tab got.
    const firefoxUserPrefs = { "dom.ipc.processPrelaunch.enabled": false }
    return new Tabs(
      await TestPage.open(run, Site.Tabs, { ready: GLOBAL, firefoxUserPrefs }),
      engine,
    )
  }
  get context() {
    return this.tab.context
  }
  /** With a slash at its end. */
  get url(): string {
    return this.tab.url
  }
  /** Any page of the site. */
  async visit(path = ""): Promise<Page> {
    const page = await this.context.newPage()
    await navigateTestPage(page, this.url + path)
    return page
  }
  ready = (page: Page): Promise<void> => this.tab.whenReady(page)
  /** A tab that has no workspace yet. */
  async bare(opener?: Page): Promise<Tab> {
    const page = opener ? await this.openedBy(opener) : await this.visit()
    await this.ready(page)
    const work = ([name, op, args]: Asked): unknown =>
      (globalThis as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(op, ...args)
    const call = async (op: string, ...args: readonly unknown[]) =>
      (await page.evaluate<unknown, Asked>(work, [GLOBAL, op, Array.from(args)])) as never
    return { page, call }
  }
  private async openedBy(opener: Page): Promise<Page> {
    const opened = this.context.waitForEvent("page")
    await opener.evaluate("void window.open('/')")
    return opened
  }
  async open(volume: string, { opener, ...options }: OpenOptions = {}): Promise<Tab> {
    const tab = await this.bare(opener)
    await this.inTime("open", tab.call("open", volume, options))
    return tab
  }
  async inTime<T>(what: string, work: Promise<T>, limitMs = HANG_MS): Promise<T> {
    const done = await Promise.race([work.then((value) => ({ value })), Bun.sleep(limitMs)])
    if (!done) throw new Error(`it hangs: ${what}. ${await this.states()}`)
    return done.value
  }
  /** For a hang: what every tab says of itself. */
  private async states(): Promise<string> {
    const said = this.context
      .pages()
      .map((page) =>
        Promise.race([
          page.evaluate(`globalThis.${GLOBAL}("state")`).catch(String),
          Bun.sleep(STATE_MS).then(() => "no answer"),
        ]),
      )
    return JSON.stringify(await Promise.all(said))
  }
  sh = (tab: Tab, script: string): Promise<Shell> =>
    this.inTime(script, tab.call<Shell>("sh", script))
  until = (tab: Tab, ...states: readonly string[]): Promise<string> =>
    this.inTime(`until ${states.join(" or ")}`, tab.call<string>("until", ...states))
  state = (tab: Tab): Promise<State> => tab.call<State>("state")

  /** What the next page in this tab would hear. */
  note = async (tab: Tab): Promise<string> => (await tab.call<string[]>("note")).join()
  /** The same, as soon as there is something. */
  async noteSoon(tab: Tab): Promise<string> {
    const end = performance.now() + MORE_MS
    while (performance.now() < end) {
      const note = await this.note(tab)
      if (note !== "") return note
      await Bun.sleep(LOOK_MS)
    }
    return ""
  }
  /** Whether there is nothing left to say, after a moment at most. */
  async isNoteGone(tab: Tab): Promise<boolean> {
    const end = performance.now() + MORE_MS
    while (performance.now() < end) {
      if ((await this.note(tab)) === "") return true
      await Bun.sleep(LOOK_MS)
    }
    return false
  }

  // One program writes and syncs numbered records, and says which were saved.

  said = async (tab: Tab): Promise<number> => Number((await this.sh(tab, "files said said")).out)
  verify = async (tab: Tab): Promise<number> => Number((await this.sh(tab, "files verify rec")).out)
  /** Waits until the program has saved more than `before` records, and says how many. */
  async more(tab: Tab, before: number): Promise<number> {
    const end = performance.now() + MORE_MS
    while (performance.now() < end) {
      const now = await this.said(tab)
      if (now > before) return now
      await Bun.sleep(LOOK_MS)
    }
    return before
  }
  /** Starts it in the background of this tab. */
  record = (tab: Tab): Promise<void> => this.beginRecording(tab, "files record rec 100000 >said")
  /**
   * The same with pauses, for a case that takes long. Without them it writes up to 900 MB meanwhile, and WebKit on Linux gives a
   * site 1,000. Then it hears that there is no space left, and ends.
   */
  recordSlowly = (tab: Tab): Promise<void> =>
    this.beginRecording(
      tab,
      "i=0; while [ $i -lt 2000 ]; do files record rec 20 || exit; sleep 0.05; i=$((i+1)); done >said",
    )
  private async beginRecording(tab: Tab, script: string): Promise<void> {
    await tab.call("begin", script)
    if ((await this.more(tab, 0)) === 0)
      throw new Error(`nothing was saved: ${await tab.call<string>("diagnose")}`)
  }

  check(what: string, isRight: boolean, seen: unknown): void {
    if (!isRight) this.wrong.push(`not so: ${what}. ${JSON.stringify(seen)}`)
  }
  /** Runs one case, closes its tabs, and answers what `check` found. */
  async run(work: () => Promise<void>): Promise<string> {
    this.wrong = []
    try {
      await work()
    } finally {
      // The first page stays: WebKit ends with its last one.
      const others = this.context.pages().filter((page) => page !== this.tab.page)
      for (const page of others) await page.close().catch(() => undefined)
    }
    return this.wrong.join("\n")
  }

  private async processes(name: RegExp): Promise<number[]> {
    const pids = await processesOf(this.tab.profile)
    const command = ["ps", "-ww", "-o", "pid=,args=", "-p", pids.join(",")]
    const lines = (await new Response(Bun.spawn(command).stdout).text()).split("\n")
    return lines.filter((line) => name.test(line)).map((line) => Number.parseInt(line, 10))
  }
  pageProcesses = (): Promise<number[]> => this.processes(PAGE_PROCESS[this.engine])
  networkProcesses = (): Promise<number[]> => this.processes(NETWORK_PROCESS)
}
