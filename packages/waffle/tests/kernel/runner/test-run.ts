/** What a suite gets: the plan, a browser when it wants one, and somebody to tell the results. */
import { appendFileSync } from "node:fs"
import { LOCK_MISUSED } from "../../../../../lab/files/src/shared/lock.ts"
import type { BrowserRunnerLifecycle } from "../../../testing/browser-runner-lifecycle.ts"
import { type Plan, type Row, RowKind } from "./plan.ts"

/** How long somebody may look for what hangs. */
const LOOK_MS = 3000
/** So much of what the page said during a case is shown with what was wrong. */
const SAID_LINES = 20
/** Answers what is wrong, or nothing. */
export type Work = () => Promise<string | undefined | void>
interface Ended {
  readonly problem: string | undefined
  readonly isLate?: boolean
}

export class TestRun {
  version = ""
  /** What has to be closed when the suite is through, or has failed. */
  readonly closers: (() => Promise<void>)[] = []
  /** What the page has said since the case began. */
  private said: string[] = []
  constructor(
    readonly plan: Plan,
    readonly lifecycle: BrowserRunnerLifecycle,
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
    { limitMs, known, describe, recover }: TestOptions = {},
  ): Promise<boolean> {
    this.write({ kind: RowKind.Begin, name })
    this.said = []
    const started = performance.now()
    const ended = this.limited(work, limitMs, describe)
    const { problem: answer, isLate = false } = await ended.catch(
      (error: unknown) =>
        ({
          problem: String(error),
        }) as Ended,
    )
    const ms = Math.round(performance.now() - started)
    // A page can only say so in an error that nobody waits for. Whatever the case answers, it is wrong then.
    const misuse = this.said.find((line) => line.includes(LOCK_MISUSED))
    const problem = [answer, misuse].find(Boolean)
    this.write({
      kind: RowKind.End,
      name,
      ms,
      ...(problem && { problem: known ? problem : this.withSaid(problem) }),
      ...(known && { known }),
    })
    if (isLate) await recover?.()
    return !problem
  }
  private async limited(
    work: Work,
    limitMs: number | undefined,
    describe?: () => Promise<string>,
  ): Promise<Ended> {
    const working = work().then((problem) => ({ problem }) as Ended)
    if (limitMs === undefined) return working
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), limitMs)
    })
    const ended = await Promise.race([working, late])
    clearTimeout(timer)
    if (ended) return ended
    const where = describe && (await Promise.race([describe().catch(String), Bun.sleep(LOOK_MS)]))
    return { problem: `it did not end in ${limitMs} ms. ${where ?? ""}`, isLate: true }
  }
  /** A line for whoever reads the output, such as a number. */
  note(text: string): void {
    this.write({ kind: RowKind.Note, text })
  }
  private withSaid(problem: string): string {
    if (this.said.length === 0) return problem
    return [problem, "The page said:"].concat(this.said.slice(-SAID_LINES)).join("\n")
  }
  log(text: string): void {
    this.said.push(text)
    appendFileSync(this.plan.log, `${text}\n`)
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
  readonly describe?: () => Promise<string>
  /** Then puts things right for the next case. */
  readonly recover?: () => Promise<unknown>
}
