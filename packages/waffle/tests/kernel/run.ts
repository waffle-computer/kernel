/** Runs the kernel's tests in Bun and in browsers. See `README.md`, or start it without arguments. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { CommandCleanupError } from "../../scripts/owned-command.ts"
import { runBrowserSuite } from "../../scripts/browser-command.ts"
import {
  type Command,
  type Job,
  listSuites,
  mayMatch,
  readCommand,
  USAGE,
  UsageError,
} from "./runner/command.ts"
import { makeRunFolder } from "./runner/folder.ts"
import { Engine } from "./runner/names.ts"
import { endLeftSession } from "./runner/safari.ts"
import type { Plan } from "./runner/plan.ts"
import { type Comparisons, prepare } from "./runner/prepare.ts"
import {
  isSurprise,
  type JobResult,
  type Outcome,
  outcomeOf,
  PartProgress,
  printSummary,
  printSurprise,
  seconds,
  titleOf,
} from "./runner/report.ts"
import { isLargePart, MANY_MEMORIES } from "./runner/suite.ts"
import { SUITES } from "./runner/suites.ts"

const EXIT = { Right: 0, Wrong: 1, Usage: 2 } as const
const NO_CASE = "No case has such a name"
const TIME_IS_OVER = "the time is over"
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
/** A case that ends its browser is skipped by the next one. So often at most. */
const MOST_BROWSERS = 6
/** The supervisor gives a part this long after its own limit, so that the part closes its browser itself. */
const GRACE_MS = 15_000

class Run {
  private readonly stopped = new AbortController()
  private readonly results: JobResult[] = []
  /** How long the parts of a suite took together, by title. */
  private readonly times = new Map<string, number>()
  private sides: Comparisons = new Map()
  private readonly progress = new PartProgress()
  private parts = 0
  private reason = ""
  /** The parts whose browser is there now. */
  private readonly active = new Set<Plan>()
  /** Of the parts that somebody may have to look into. */
  private readonly logs: string[] = []
  constructor(
    private readonly command: Command,
    private readonly folder: string,
  ) {}

  stop(reason: string): void {
    if (this.stopped.signal.aborted) return
    this.reason = reason
    console.log(`Stopping: ${reason}`)
    this.record(Array.from(this.active, (plan) => outcomeOf(plan, { stopped: reason })))
    this.stopped.abort()
  }
  /** Counts and prints what came of some parts, first what they have done. */
  private record(outcomes: readonly Outcome[]): void {
    for (const note of outcomes.flatMap(({ notes }) => notes)) console.log(note)
    const all = outcomes.flatMap(({ results }) => results)
    const done = all.filter(({ isInterrupted }) => !isInterrupted)
    const sorted = done.concat(all.filter(({ isInterrupted }) => isInterrupted))
    for (const result of sorted.filter(isSurprise)) printSurprise(result)
    this.results.push(...sorted)
    this.logs.push(...outcomes.flatMap(({ logs }) => logs))
  }
  /** Without time for another look, somebody may need them. */
  get keptLogs(): readonly string[] {
    return this.reason === TIME_IS_OVER ? this.logs.filter((file) => existsSync(file)) : []
  }
  async everything(): Promise<number> {
    const { jobs, limitMs, sideBySide, json } = this.command
    const timer = setTimeout(() => this.stop(TIME_IS_OVER), limitMs)
    const started = performance.now()
    try {
      this.sides = await prepare(jobs, this.command.wanted, this.folder, this.stopped.signal)
      console.log(
        `Built in ${seconds(performance.now() - started)}. ${jobs.length} parts, ${sideBySide} at a time.`,
      )
      const oneByOne = async (row: Iterable<Job>): Promise<void> => {
        for (const job of row) if (!this.stopped.signal.aborted) await this.part(job)
      }
      const work = async (queue: Iterable<readonly Job[]>): Promise<void> => {
        for (const row of queue) await oneByOne(row)
      }
      const inSafari = jobs.filter(({ engine }) => engine === Engine.Safari)
      const elsewhere = jobs.filter(({ engine }) => engine !== Engine.Safari)
      const large = elsewhere.filter(({ part }) => isLargePart(part))
      const others = elsewhere.filter(({ part }) => !isLargePart(part))
      // The large ones follow each other, so that two of them never meet.
      const queue = [large].concat(others.map((job) => [job])).values()
      // Safari has one session at a time.
      const working = Array.from({ length: sideBySide }, () => work(queue)).concat(
        oneByOne(inSafari),
      )
      await Promise.all(working)
    } finally {
      clearTimeout(timer)
    }
    printSummary(this.results, this.times)
    console.log(`All of it took ${seconds(performance.now() - started)}.`)
    if (this.keptLogs.length > 0)
      console.log(`These logs stay until the next run:\n  ${this.keptLogs.join("\n  ")}`)
    if (json) await Bun.write(json, `${JSON.stringify(this.results, null, 1)}\n`)
    if (this.reason) return EXIT.Wrong
    if (this.results.length === 0) console.log(NO_CASE)
    const isRight = this.results.length > 0 && !this.results.some(isSurprise)
    return isRight ? EXIT.Right : EXIT.Wrong
  }
  private async part(job: Job): Promise<void> {
    const title = titleOf(job)
    const started = performance.now()
    const done: string[] = []
    for (let browsers = 0; browsers < MOST_BROWSERS; browsers++) {
      if (await this.browser(job, done)) break
    }
    const now = performance.now()
    this.times.set(title, (this.times.get(title) ?? 0) + now - started)
    if (this.stopped.signal.aborted) return
    const update = this.progress.complete(now, this.command.jobs.length)
    if (update) console.log(`${update} — ${title}, ${job.part}`)
  }
  /** Answers whether the part is through, or whether another browser has to go on. */
  private async browser(job: Job, done: string[]): Promise<boolean> {
    const at = join(this.folder, `part-${this.parts++}`)
    const { limitMs, makesManyMemories = false } = SUITES[job.suite]!
    const { wanted, knownLimitMs } = this.command
    const plan: Plan = {
      ...job,
      wanted,
      done,
      limitMs,
      knownLimitMs,
      folder: this.folder,
      sides: this.sides.get(job.suite) ?? [],
      rows: `${at}.jsonl`,
      log: `${at}.log`,
      browserLog: `${at}.browser.log`,
    }
    this.active.add(plan)
    const problem = await runBrowserSuite(
      [process.execPath, join(import.meta.dir, "runner/part.ts"), JSON.stringify(plan)],
      {
        cwd: process.cwd(),
        env: {
          // Playwright writes there what the browser's processes say.
          DEBUG: "pw:browser",
          DEBUG_FILE: plan.browserLog,
          ...(makesManyMemories && MANY_MEMORIES),
          ...process.env,
          STORAGE_SCRATCH_ROOT: this.folder,
          PROCESS_SCRATCH_ROOT: this.folder,
        },
        signal: this.stopped.signal,
        timeoutMs: limitMs + GRACE_MS,
      },
    ).then(
      () => undefined,
      (error: Error) => error.message.split(":")[0]!,
    )
    // What it had done until then is counted already.
    if (this.stopped.signal.aborted) return true
    this.active.delete(plan)
    const outcome = outcomeOf(plan, { problem })
    this.record([outcome])
    done.push(...outcome.results.map(({ name }) => name))
    return outcome.isThrough
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const command = readCommand(argv)
  if (!(await mayMatch(command))) {
    console.log(NO_CASE)
    if (command.json) await Bun.write(command.json, "[]\n")
    return EXIT.Wrong
  }
  const folder = await makeRunFolder()
  const run = new Run(command, folder.path)
  for (const signal of SIGNALS) process.on(signal, () => run.stop(`got ${signal}`))
  let canRemove = true
  try {
    return await run.everything()
  } catch (error) {
    canRemove = !(error instanceof CommandCleanupError)
    throw error
  } finally {
    await endLeftSession(folder.path)
    if (canRemove) await folder.remove(run.keptLogs)
  }
}
try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (!(error instanceof UsageError) && process.argv.length > 2) throw error
  console.log(
    `${process.argv.length > 2 ? `${String((error as Error).message)}\n\n` : ""}${USAGE}${listSuites()}`,
  )
  process.exitCode = EXIT.Usage
}
