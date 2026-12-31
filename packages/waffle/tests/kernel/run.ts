/** Runs the kernel's tests in Bun and in browsers. See `README.md`, or start it without arguments. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import { CommandCleanupError } from "../../scripts/owned-command.ts"
import { runBrowserSuite } from "../../scripts/browser-command.ts"
import {
  type Command,
  type Job,
  listSuites,
  readCommand,
  USAGE,
  UsageError,
} from "./runner/command.ts"
import { makeRunFolder } from "./runner/folder.ts"
import { Engine } from "./runner/names.ts"
import { endLeftSession } from "./runner/safari.ts"
import { namesMisuse, type Plan } from "./runner/plan.ts"
import { type Comparisons, prepare } from "./runner/prepare.ts"
import {
  isSurprise,
  type JobResult,
  lastOf,
  printSummary,
  printSurprise,
  readRows,
  seconds,
  sinceLastRow,
  titleOf,
} from "./runner/report.ts"
import { isLargePart, MANY_MEMORIES } from "./runner/suite.ts"
import { SUITES } from "./runner/suites.ts"

const EXIT = { Right: 0, Wrong: 1, Usage: 2 } as const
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
  private parts = 0
  private reason = ""
  /** The parts whose browser is there now. */
  private readonly active = new Set<Plan>()
  /** What each part had under way that wasn't through when the run was stopped. */
  private readonly interrupted = new Map<Plan, Omit<JobResult, "job">>()
  constructor(
    private readonly command: Command,
    private readonly folder: string,
  ) {}

  stop(reason: string): void {
    if (this.stopped.signal.aborted) return
    this.reason = reason
    console.log(`Stopping: ${reason}`)
    // Before the parts hear of it: one that closes its browser writes down what ran there as if it had failed by itself.
    for (const plan of this.active) this.interrupt(plan)
    this.stopped.abort()
  }
  /** It may be what hangs, or only one that others have kept from its end. */
  private interrupt(plan: Plan): void {
    const { running, isOver } = readRows(plan.rows)
    if (isOver) return
    const ms = sinceLastRow(plan.rows)
    this.interrupted.set(plan, {
      name: running ?? `part ${plan.part}`,
      ms,
      isInterrupted: true,
      problem: `${this.reason}, and it was under way for ${seconds(ms)}\n${lastOf(plan.log)}`,
    })
  }
  /** Nobody could look again why something was still under way when the time was over. */
  get keptLogs(): readonly string[] {
    if (this.reason !== TIME_IS_OVER) return []
    return Array.from(this.interrupted.keys())
      .flatMap(({ rows, log, browserLog }) => [rows, log, browserLog])
      .filter((file) => existsSync(file))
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
      console.log(
        `The logs of what was interrupted stay until the next run:\n  ${this.keptLogs.join("\n  ")}`,
      )
    if (json) await Bun.write(json, `${JSON.stringify(this.results, null, 1)}\n`)
    if (this.reason) return EXIT.Wrong
    if (this.results.length === 0) console.log("No case has such a name")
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
    this.times.set(title, (this.times.get(title) ?? 0) + performance.now() - started)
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
    const ended = await runBrowserSuite(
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
    this.active.delete(plan)
    const { results, notes, misuses, left, running, isOver } = readRows(plan.rows)
    const add = (result: Omit<JobResult, "job">): void => {
      const whole = { ...result, job }
      this.results.push(whole)
      done.push(result.name)
      if (isSurprise(whole)) printSurprise(whole)
    }
    const unnamed = misuses.map((problem) => ({
      name: `part ${job.part}, the kernel's lock`,
      ms: 0,
      problem,
    }))
    if (this.stopped.signal.aborted) {
      // It is not through, so its cases say nothing. But a misuse may be why it had to be stopped.
      const interrupted = this.interrupted.get(plan) ?? []
      results
        .filter(({ problem }) => namesMisuse(problem))
        .concat(unnamed, interrupted)
        .forEach(add)
      return true
    }
    for (const note of notes) console.log(`${titleOf(job)}: ${note}`)
    results.concat(unnamed).forEach(add)
    if (isOver && !ended) return true
    const problem = `${ended ?? "It ended too early"}\n${lastOf(plan.log)}`
    add({ name: running ?? `part ${job.part}`, ms: 0, problem })
    const isStuck = results.length === 0 && running === undefined
    return left.length === 0 || isStuck
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const command = readCommand(argv)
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
