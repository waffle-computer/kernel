/** Several tabs of one browser that share a workspace, and what a case does with them. */
import type { Page } from "playwright"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { Engine, isPlaywright, type PlaywrightEngine } from "./names.ts"
import { processesOf } from "./folder.ts"
import { TestPage } from "./page.ts"
import { Site } from "./sites.ts"
import type { TestRun } from "./test-run.ts"
import { describeThreads } from "./threads.ts"

const GLOBAL = "tabs"
/** Longer than a tab gives its disk Worker to start and then its programs' Workers, 20 seconds each. */
const HANG_MS = 60_000
const STATE_MS = 2000
/** So long a page that is left waits for its last commit, see `LAST_COMMIT_MS` in `tab.ts`. */
const PATIENCE_MS = 200
/** With a disk that takes longer than this for a save, one that has begun and the last one may take longer than that. */
const SLOW_MS = PATIENCE_MS / 4
const TOO_SLOW = "the disk was too slow when this page was left"
/** Forget what the page before has heard. */
const FORGET = `localStorage.removeItem("left")`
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
/** What a page has heard when it was left. */
export interface Left {
  readonly ms: number
  readonly isSaved: boolean
}
export interface Tab {
  readonly page: Page
  call<T>(op: string, ...args: readonly unknown[]): Promise<T>
}
export type OpenOptions = {
  readonly checkpointAt?: number
  readonly keepsWhenHidden?: boolean
  /** Where its Workers come from. */
  readonly sources?: { readonly disk: string }
}

interface DiskNumbers {
  readonly commits: number
  readonly writeUs: number
  readonly flushUs: number
}
interface Kept {
  readonly out: string
  readonly left: Left | null
}
type Asked = [name: string, op: string, args: unknown[]]
/** No file, but an answer that comes late. A page that waits for it does nothing else and hears nothing. */
const HELD = "/held"
class HeldAnswer {
  private asked = Promise.withResolvers<() => void>()
  readonly respond = (path: string): Promise<Response> | undefined => {
    if (path !== HELD) return undefined
    return new Promise((answer) => this.asked.resolve(() => answer(new Response())))
  }
  /** What comes out gives the answer. */
  async whenAsked(): Promise<() => void> {
    const answer = await this.asked.promise
    this.asked = Promise.withResolvers()
    return answer
  }
}
export class Tabs {
  private wrong: string[] = []
  private constructor(
    private readonly tab: TestPage,
    readonly engine: PlaywrightEngine,
    private readonly held: HeldAnswer,
  ) {}
  static async open(run: TestRun): Promise<Tabs> {
    const { engine } = run.plan
    if (!isPlaywright(engine)) throw new Error(`${engine} has no tabs`)
    // With a process kept ready for the next tab, nobody can tell which process a tab got.
    const firefoxUserPrefs = { "dom.ipc.processPrelaunch.enabled": false }
    const held = new HeldAnswer()
    const options = { ready: GLOBAL, firefoxUserPrefs, respond: held.respond }
    return new Tabs(await TestPage.open(run, Site.Tabs, options), engine, held)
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
  async bare(): Promise<Tab> {
    const page = await this.visit()
    await this.ready(page)
    const work = ([name, op, args]: Asked): unknown =>
      (globalThis as unknown as Record<string, (...args: unknown[]) => unknown>)[name]!(op, ...args)
    const call = async (op: string, ...args: readonly unknown[]) =>
      (await page.evaluate<unknown, Asked>(work, [GLOBAL, op, Array.from(args)])) as never
    return { page, call }
  }
  async open(volume: string, options: OpenOptions = {}): Promise<Tab> {
    const tab = await this.bare()
    await this.inTime("open", tab.call("open", volume, options))
    return tab
  }
  async inTime<T>(what: string, work: Promise<T>): Promise<T> {
    const done = await Promise.race([work.then((value) => ({ value })), Bun.sleep(HANG_MS)])
    if (!done) throw new Error(`it hangs: ${what}. ${await this.states()}\n${await this.threads()}`)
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
  /** One that gives no answer either runs without end, or waits for something. */
  private async threads(): Promise<string> {
    const pids = (await this.pageProcesses()).concat(await this.networkProcesses())
    return describeThreads(pids)
  }
  sh = (tab: Tab, script: string): Promise<Shell> =>
    this.inTime(script, tab.call<Shell>("sh", script))
  until = (tab: Tab, ...states: readonly string[]): Promise<string> =>
    this.inTime(`until ${states.join(" or ")}`, tab.call<string>("until", ...states))
  state = (tab: Tab): Promise<State> => tab.call<State>("state")

  /** Returns once the page does nothing any more. What comes out lets it go on. */
  async standStill({ page }: Tab): Promise<() => Promise<void>> {
    const standing = page.evaluate((path) => {
      const request = new XMLHttpRequest()
      request.open("GET", path, false)
      request.send()
    }, HELD)
    const answer = await this.inTime("stand still", this.held.whenAsked())
    return () => {
      answer()
      return standing
    }
  }

  /** The page hears that it is left. In WebKit one that calls `window.close()` does too, but can't write down any more what it hears. */
  async close(tab: Tab): Promise<void> {
    await tab.page.evaluate(FORGET)
    await tab.page.close()
  }
  async reload(tab: Tab): Promise<void> {
    await tab.page.evaluate(FORGET)
    await tab.page.reload()
    await this.ready(tab.page)
  }
  /** What the page heard that was left last, or null if it heard nothing. */
  left = (tab: Tab): Promise<Left | null> => tab.call<Left | null>("left")
  /**
   * What nobody synced is there after `close` or `reload`, or the page before has heard that the disk took too long. `script`
   * prints it.
   */
  async keeps(tab: Tab, script: string, expected: string): Promise<[isRight: boolean, seen: Kept]> {
    const { out } = await this.sh(tab, script)
    const left = await this.left(tab)
    const gaveUp = left?.isSaved === false && left.ms >= PATIENCE_MS
    return [out === expected || gaveUp, { out, left }]
  }

  /** The disk of this tab takes so long for a save that a page may give up before the last one is there. */
  async hasSlowDisk(tab: Tab): Promise<boolean> {
    const { commits, writeUs, flushUs } = await tab.call<DiskNumbers>("numbers")
    return (writeUs + flushUs) / commits > SLOW_MS * 1000
  }
  /** The page has waited long enough for its last save, and the tab says so. */
  gaveUp = ({ isSaved, ms }: Left, story: readonly string[]): boolean =>
    !isSaved && ms >= PATIENCE_MS && story[0]?.startsWith(TOO_SLOW) === true

  /** What the next page in this tab would hear. */
  note = async (tab: Tab): Promise<string> => (await tab.call<string[]>("note")).join()
  /** The same, as soon as there is something. Without a note, the case says where the tab's programs are. */
  async noteSoon(tab: Tab): Promise<string> {
    const end = performance.now() + MORE_MS
    while (performance.now() < end) {
      const note = await this.note(tab)
      if (note !== "") return note
      await Bun.sleep(LOOK_MS)
    }
    const seen: unknown = JSON.parse(await tab.call<string>("diagnose"))
    this.check(`there is a note after ${MORE_MS} ms`, false, seen)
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
