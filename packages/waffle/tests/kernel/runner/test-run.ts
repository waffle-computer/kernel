/** What a suite gets: the plan, a browser when it wants one, and somebody to tell the results. */
import { appendFileSync, existsSync, readFileSync } from "node:fs"
import type { BrowserRunnerLifecycle } from "../../../testing/browser-runner-lifecycle.ts"
import { CaseTime } from "./case-time.ts"
import { namesMisuse, type Plan, type Row, RowKind } from "./plan.ts"

/** So long whatever hangs is asked how it is. */
const ASK_MS = 2000
/** How long somebody may look for what hangs. A debugger has half a minute. */
const LOOK_MS = 45_000
/** So often somebody looks whether the page of a case that goes on has crashed. */
const CRASH_LOOK_MS = 5000
/** Where the threads are is shown for so many cases of a part that hang. With a broken kernel nearly all do, and each look takes long. */
const MOST_LOOKS = 4
/** So much of what the page said during a case is shown with what was wrong. */
const SAID_LINES = 20
/** So much of what the browser's processes wrote is shown with a page that has crashed. Chromium's stack takes about thirty lines. */
const LAST_WORDS = 40
/** Playwright marks what comes from their standard error so. */
const FROM_STDERR = "[err]"
/** What is said by something that may hang, or why it can't say it. Nothing when it gives no answer. */
export const answerOf = <T>(asked: Promise<T>): Promise<T | string | undefined> =>
  Promise.race([asked.catch(String), Bun.sleep(ASK_MS).then(() => undefined)])
/** Answers what is wrong, or nothing. One that has steps asks `time` how long each may take. */
export type Work = (time: CaseTime) => Promise<string | undefined | void>
/** An open browser, for somebody who can't ask its pages. */
export interface Watched {
  /** What its threads do. */
  threads(): Promise<string>
  /** Whether a page's process has crashed. Playwright says so only when the dump is written, which can take a minute. */
  hasCrashed(): Promise<boolean>
}
interface Ended {
  readonly problem: string | undefined
  readonly isLate?: boolean
}

export class TestRun {
  version = ""
  /** What has to be closed when the suite is through, or has failed. */
  readonly closers: (() => Promise<void>)[] = []
  readonly browsers: Watched[] = []
  private looks = 0
  /** Nobody has to look into one that is known to fail. */
  private isKnown = false
  /** What the page has said since the case began. */
  private said: string[] = []
  /** When pages have crashed since the case began. */
  private crashes: string[] = []
  /** In which case it is, or between which two. Nothing once a misuse of the lock was written down from there. */
  private place: string | undefined = "before the first case"
  constructor(
    readonly plan: Plan,
    readonly lifecycle: BrowserRunnerLifecycle,
    private readonly crashLookMs = CRASH_LOOK_MS,
  ) {}
  private write(row: Row): void {
    appendFileSync(this.plan.rows, `${JSON.stringify(row)}\n`)
  }
  /** Picks the cases that this part has to run, and says so. Then one that never comes back is noticed. */
  choose<T extends { readonly name: string }>(all: readonly T[]): T[] {
    const { wanted, done } = this.plan
    const chosen = all.filter(
      ({ name }) =>
        !done.includes(name) && (wanted.length === 0 || wanted.some((word) => name.includes(word))),
    )
    this.write({ kind: RowKind.Cases, names: chosen.map(({ name }) => name) })
    return chosen
  }
  /** Runs one case. It is right when `work` answers nothing, and otherwise the answer or the error says what is wrong. */
  async test(
    name: string,
    work: Work,
    { limitMs, known, describe, recover, crashes = false }: TestOptions = {},
  ): Promise<boolean> {
    this.write({ kind: RowKind.Begin, name })
    this.said = []
    this.crashes = []
    this.place = `in "${name}"`
    this.isKnown = known !== undefined
    const time = new CaseTime(known === undefined ? undefined : this.plan.knownLimitMs)
    const started = performance.now()
    const ended = this.limited(() => work(time), limitMs, { describe, crashes })
    const { problem: answer, isLate = false } = await ended.catch(
      (error: unknown) =>
        ({
          problem: String(error),
        }) as Ended,
    )
    const ms = Math.round(performance.now() - started)
    // A Worker that serves a call answers so. Else the page says so, in an error that nobody waits for.
    const misuse = namesMisuse(answer) ? undefined : this.said.find(namesMisuse)
    const problem = [answer, answer && this.lastWords(), misuse].filter(Boolean).join("\n")
    // Nobody knew of a misuse, whatever else is known of this case.
    const why = namesMisuse(problem) ? undefined : known
    this.write({
      kind: RowKind.End,
      name,
      ms,
      ...(problem && { problem: why ? problem : this.withSaid(problem) }),
      ...(why && { known: why }),
      ...(why && problem && time.isCut && { isCut: true }),
    })
    this.place = `after "${name}"`
    if (isLate) await recover?.()
    return !problem
  }
  private async limited(
    work: () => ReturnType<Work>,
    limitMs: number | undefined,
    { describe, crashes }: Pick<TestOptions, "describe" | "crashes">,
  ): Promise<Ended> {
    const working = work().then((problem) => ({ problem }) as Ended)
    if (limitMs === undefined) return working
    const { promise: over, resolve: end } = Promise.withResolvers<string>()
    const timer = setTimeout(() => end(`it did not end in ${limitMs} ms`), limitMs)
    const lookForCrash = async (): Promise<void> => {
      if (!(await this.hasCrashed())) return
      this.pageCrashed()
      end("the page's process crashed and writes its dump")
    }
    const looks = crashes ? undefined : setInterval(() => void lookForCrash(), this.crashLookMs)
    const ended = await Promise.race([working, over]).finally(() => {
      clearTimeout(timer)
      clearInterval(looks)
    })
    if (typeof ended !== "string") return ended
    const said = describe && (await Promise.race([describe().catch(String), Bun.sleep(LOOK_MS)]))
    const where = [said, await this.threads()].filter(Boolean).join("\n")
    return { problem: `${ended}. ${where}`, isLate: true }
  }
  private async hasCrashed(): Promise<boolean> {
    const looks = this.browsers.map((browser) => browser.hasCrashed().catch(() => false))
    return (await Promise.all(looks)).includes(true)
  }
  /**
   * For a case that hangs: where the threads of all browsers are, also when their pages answer. A page can't know that one of its
   * Workers stands still, or that the browser does something in its name.
   */
  async threads(): Promise<string> {
    if (this.isKnown || this.looks++ >= MOST_LOOKS) return ""
    const looks = Promise.all(this.browsers.map((browser) => browser.threads().catch(String)))
    const said = await Promise.race([looks, Bun.sleep(LOOK_MS)])
    return said ? said.join("\n") : `no browser said in ${LOOK_MS} ms where its threads are`
  }
  /** A line for whoever reads the output, such as a number. */
  note(text: string): void {
    this.write({ kind: RowKind.Note, text })
  }
  private withSaid(problem: string): string {
    if (this.said.length === 0) return problem
    return [problem, "The page said:"].concat(this.said.slice(-SAID_LINES)).join("\n")
  }
  /**
   * The process of a page has ended. Whoever waits for a page of WebKit hears only that it was closed. A case may end one on
   * purpose, so only one that is wrong says it.
   */
  pageCrashed(): void {
    this.crashes.push(new Date().toISOString())
  }
  private lastWords(): string | undefined {
    const { crashes, plan } = this
    if (crashes.length === 0) return undefined
    const lines = existsSync(plan.browserLog)
      ? readFileSync(plan.browserLog, "utf8").split("\n")
      : []
    const words = lines.filter((line) => line.includes(FROM_STDERR)).slice(-LAST_WORDS)
    return [`A page crashed at ${crashes.join(" and ")}. The browser's last words:`]
      .concat(words)
      .join("\n")
  }
  log(text: string): void {
    if (this.place && namesMisuse(text)) this.writeMisuse(text)
    this.said.push(text)
    appendFileSync(this.plan.log, `${text}\n`)
  }
  /** At once, because the browser may end next. The first one of each place: what follows it often comes from it. */
  private writeMisuse(misuse: string): void {
    this.write({ kind: RowKind.Misuse, problem: this.withSaid(`${this.place}: ${misuse}`) })
    this.place = undefined
  }
  over(): void {
    this.write({ kind: RowKind.Over, version: this.version })
  }
}
export interface TestOptions {
  readonly limitMs?: number
  /** Why this kernel is known to fail it. */
  readonly known?: string | undefined
  /** Says where everything is when the time is over. */
  readonly describe?: () => Promise<string | undefined>
  /** Then puts things right for the next case. */
  readonly recover?: () => Promise<unknown>
  /** It makes a page crash, so that this is no reason to end it. */
  readonly crashes?: boolean | undefined
}
