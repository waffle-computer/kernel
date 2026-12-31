/** Reads what a part has written, and prints it for people. */
import { existsSync, readFileSync, statSync } from "node:fs"
import type { Job } from "./command.ts"
import { Engine } from "./names.ts"
import { type Plan, type Result, type Row, RowKind } from "./plan.ts"

const PROGRESS_INTERVAL_MS = 30_000

/** Count completed parts across all workers, including those between updates. */
export class PartProgress {
  private finished = 0
  private next = 0

  complete(now: number, total: number): string | undefined {
    this.finished++
    if (now < this.next) return
    this.next = now + PROGRESS_INTERVAL_MS
    return `Finished ${this.finished} of ${total}`
  }
}

const LOG_LINES = 30
export interface PartReport {
  readonly results: Result[]
  readonly notes: string[]
  /** Misuses of the kernel's lock that no result names: no case ran, or it never came to its end. */
  readonly misuses: string[]
  /** Cases that it was to run and has not begun. */
  left: readonly string[]
  /** What ran when it ended too early. */
  running?: string | undefined
  /** How the lock was misused in that case. */
  runningMisuse?: string | undefined
  isOver: boolean
  version: string
}
export function readRows(path: string): PartReport {
  const report: PartReport = {
    results: [],
    notes: [],
    misuses: [],
    left: [],
    isOver: false,
    version: "",
  }
  const text = existsSync(path) ? readFileSync(path, "utf8") : ""
  // A part that still runs, or was killed, may be in the middle of its last row.
  const rows = text.slice(0, text.lastIndexOf("\n") + 1).split("\n")
  for (const row of rows.filter(Boolean)) add(report, JSON.parse(row) as Row)
  if (report.runningMisuse) report.misuses.push(report.runningMisuse)
  const ended = new Set(report.results.map(({ name }) => name))
  report.left = report.left.filter((name) => !ended.has(name) && name !== report.running)
  return report
}
function add(report: PartReport, row: Row): void {
  switch (row.kind) {
    case RowKind.Cases:
      report.left = row.names
      return
    case RowKind.Begin:
      report.running = row.name
      return
    case RowKind.End:
      report.running = undefined
      report.runningMisuse = undefined
      report.results.push(row)
      return
    case RowKind.Note:
      report.notes.push(row.text)
      return
    case RowKind.Misuse:
      if (report.running === undefined) report.misuses.push(row.problem)
      else report.runningMisuse = row.problem
      return
    case RowKind.Over:
      report.isOver = true
      report.version = row.version
  }
}
const lastOf = (log: string): string =>
  existsSync(log)
    ? readFileSync(log, "utf8").trimEnd().split("\n").slice(-LOG_LINES).join("\n")
    : ""

/** How long ago a part wrote its last row, in milliseconds. That is when its case began, or said something since. */
const sinceLastRow = (rows: string): number =>
  existsSync(rows) ? Math.max(0, Date.now() - statSync(rows).mtimeMs) : 0

const placeOf = ({ engine, kernel }: Job): string =>
  engine === Engine.Linux ? engine : `${engine}, ${kernel} kernel`
export const titleOf = (job: Job): string => `${job.suite} in ${placeOf(job)}`

/** Not what a list of known failures says: it fails and nobody knew, or it is right and the list says otherwise. */
export const isSurprise = ({ problem, known }: Result): boolean =>
  (problem === undefined) === (known !== undefined)

const Verdict = { Right: "right", Wrong: "WRONG", Interrupted: "INTERRUPTED" } as const
/** What is said of a suite. One that was stopped is not right, but nothing was wrong with it so far. */
function verdictOf(all: readonly Result[]): string {
  if (all.some((one) => isSurprise(one) && !one.isInterrupted)) return Verdict.Wrong
  return all.some(({ isInterrupted }) => isInterrupted) ? Verdict.Interrupted : Verdict.Right
}

export interface JobResult extends Result {
  readonly job: Job
}
/** How a part ended: by itself, perhaps with a `problem`, or because the whole run was `stopped` for this reason. */
export interface PartEnd {
  readonly problem?: string | undefined
  readonly stopped?: string
}
/** What came of a part. */
export interface Outcome {
  /** In the order in which it came. What was under way at the end is the last one. */
  readonly results: readonly JobResult[]
  readonly notes: readonly string[]
  /** What somebody can look at later, if there is a reason to. */
  readonly logs: readonly string[]
  /** Nothing is left for another browser. */
  readonly isThrough: boolean
}
/**
 * The one place that decides what the rows of a part mean. For a part that is `stopped` it has to look before the part hears of it.
 * One that closes its browser writes down what ran there as if it had failed by itself.
 */
export function outcomeOf(plan: Plan, end: PartEnd): Outcome {
  const { suite, engine, kernel, part, rows, log, browserLog } = plan
  const job = { suite, engine, kernel, part }
  const { results, notes, misuses, left, running, isOver } = readRows(rows)
  const unnamed = misuses.map((problem) => ({
    name: `part ${part}, the kernel's lock`,
    ms: 0,
    problem,
  }))
  const isClosing = isOver && end.stopped !== undefined
  const isDone = isClosing || (isOver && end.problem === undefined)
  const all = results
    .concat(unnamed, isDone ? [] : openOne(plan, running, end))
    .map((result) => ({ ...result, job }))
  const isStuck = results.length === 0 && running === undefined
  // Its cases say nothing of that. What went wrong there, or why it takes so long, is only in its log.
  const closing = isClosing
    ? [indented(`part ${part} was through and only closing\n${lastOf(log)}`)]
    : []
  return {
    results: all,
    notes: notes.concat(closing).map((note) => `${titleOf(job)}: ${note}`),
    logs: isClosing || all.some(isSurprise) ? [rows, log, browserLog] : [],
    isThrough: isDone || left.length === 0 || isStuck,
  }
}
/** What had begun and never came to its end. When the run was stopped it may be what hangs, or only one that had no time left. */
function openOne(plan: Plan, running: string | undefined, { problem, stopped }: PartEnd): Result {
  const one = { name: running ?? `part ${plan.part}`, ms: 0 }
  const last = lastOf(plan.log)
  if (stopped === undefined)
    return { ...one, problem: `${problem ?? "It ended too early"}\n${last}` }
  const silent = seconds(sinceLastRow(plan.rows))
  return {
    ...one,
    isInterrupted: true,
    problem: `${stopped}, and its part had written nothing for ${silent}\n${last}`,
  }
}
/** The first line, and all others a little to the right of it. */
const indented = (text: string): string => text.trimEnd().replaceAll("\n", "\n  ")
export function printSurprise({ job, name, problem, known, isInterrupted }: JobResult): void {
  if (problem === undefined) {
    console.log(`RIGHT NOW  ${name} — ${titleOf(job)}\n  Remove its note: ${known}`)
    return
  }
  const verdict = isInterrupted ? Verdict.Interrupted : Verdict.Wrong
  console.log(indented(`${verdict}  ${name} — ${titleOf(job)}\n${problem}`))
}

/** So many names are read, and more are only a number. */
const FEW_NAMES = 20
const SECOND_MS = 1000
export const seconds = (ms: number): string => `${(ms / SECOND_MS).toFixed(1)} s`

/** One line for each suite, engine and kernel, with the time that its parts took together. */
export function printSummary(
  results: readonly JobResult[],
  times: ReadonlyMap<string, number>,
): void {
  const groups = Map.groupBy(results, ({ job }) => titleOf(job))
  for (const [title, some] of groups) {
    const all = some.filter(({ isInterrupted }) => !isInterrupted)
    const right = all.filter(({ problem }) => problem === undefined).length
    const known = all.filter(
      ({ problem, known: why }) => problem !== undefined && why !== undefined,
    ).length
    const more = known > 0 ? `, ${known} known to fail` : ""
    const open = some.length - all.length
    const stopped = open > 0 ? `, ${open} interrupted` : ""
    console.log(
      `${verdictOf(some)}  ${title}: ${right} of ${all.length} right${more}${stopped}, ${seconds(times.get(title) ?? 0)}`,
    )
    printCut(all.filter(({ isCut }) => isCut).map(({ name }) => name))
  }
}
/** Those that were ended early may be right by now, only slowly. Nobody would hear of it otherwise. */
function printCut(names: readonly string[]): void {
  if (names.length === 0) return
  const list = names.length > FEW_NAMES ? "" : `:\n    ${names.join("\n    ")}`
  console.log(`  ${names.length} of those known to fail cut off by --known-seconds${list}`)
}
