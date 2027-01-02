import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { Coverage, Violation } from "./properties.ts"
import { formatSeed, parseSeed, type Seed } from "./random.ts"
import type { Runner, RunReport } from "./run.ts"
import { type AnySuite, openRunner } from "./runner.ts"
import { formatTrace, parseTrace, type Verdict } from "./trace.ts"

/** The first argument of a process that runs a share of a campaign. The second is the kind of its job, and the job comes as its input. */
export const WORKER_ARGUMENT = "worker"

export const JobKind = { SEEDS: "seeds", REPLAY: "replay" } as const

/** What a worker process is started for. Seeds travel as text, since JSON has no 64-bit integers. */
export type Job =
  | {
      readonly kind: typeof JobKind.SEEDS
      readonly suite: string
      readonly mutant: string | undefined
      readonly seeds: readonly string[]
      /** Where the traces of failures go. */
      readonly out: string
      /** How many smaller cases to try for each kind of failure. */
      readonly maxShrinkRuns: number
      /** The hash that each seed had in another process. A run with a different one sends its trace. */
      readonly expected?: readonly string[]
    }
  | { readonly kind: typeof JobKind.REPLAY; readonly path: string }

type SeedsJob = Extract<Job, { readonly kind: typeof JobKind.SEEDS }>

export const MessageKind = {
  /** What the process does next. A run that loops for ever is known only by this. */
  BEGIN: "begin",
  RUN: "run",
  /** One smaller case of a failure was tried. It only shows that the process is alive. */
  TRIED: "tried",
  FAILURE: "failure",
  DONE: "done",
  ERROR: "error",
} as const

export interface RunSummary {
  readonly seed: string
  readonly verdict: Verdict
  readonly hash: string
  readonly events: number
  readonly coverage: Coverage
  /** Only of a run that was expected to have another hash. */
  readonly lines?: readonly string[]
}

export interface FailureSummary {
  readonly seed: string
  readonly violation: Violation
  readonly events: number
  /** The trace of the seed itself. */
  readonly trace: string
  /** The trace of the smallest case that fails in the same way. */
  readonly minimized: string
  readonly minimizedEvents: number
}

export interface Usage {
  readonly prepareMs: number
  readonly runMs: number
  readonly peakBytes: number
}

export type WorkerMessage =
  | { readonly kind: typeof MessageKind.BEGIN; readonly what: string }
  | { readonly kind: typeof MessageKind.RUN; readonly run: RunSummary }
  | { readonly kind: typeof MessageKind.TRIED }
  | { readonly kind: typeof MessageKind.FAILURE; readonly failure: FailureSummary }
  | { readonly kind: typeof MessageKind.DONE; readonly usage: Usage }
  | { readonly kind: typeof MessageKind.ERROR; readonly detail: string }

type Send = (message: WorkerMessage) => void

export function suiteNamed(suites: readonly AnySuite[], name: string): AnySuite {
  const suite = suites.find((candidate) => candidate.name === name)
  if (suite) return suite
  throw new Error(`No suite ${name}. There are: ${suites.map((known) => known.name).join(", ")}`)
}

function summaryOf(
  seed: string,
  { verdict, hash, events, coverage, lines }: RunReport,
  expected = hash,
): RunSummary {
  const summary = { seed, verdict, hash, events, coverage }
  return hash === expected ? summary : { ...summary, lines }
}

/** Shrink a failure and keep both traces. */
async function keepFailure(
  runner: Runner,
  seed: Seed,
  report: RunReport,
  { suite, mutant, out, maxShrinkRuns }: SeedsJob,
  send: Send,
): Promise<FailureSummary> {
  const tried = () => send({ kind: MessageKind.TRIED })
  send({ kind: MessageKind.BEGIN, what: `a smaller case of seed ${formatSeed(seed)}` })
  const smallest = await runner.shrink(seed, report, tried, maxShrinkRuns)
  const name = [suite, mutant, formatSeed(seed)].filter(Boolean).join("-")
  const trace = join(out, `${name}.jsonl`)
  const minimized = join(out, `${name}.min.jsonl`)
  await mkdir(out, { recursive: true })
  await Bun.write(trace, formatTrace(report.lines))
  await Bun.write(minimized, formatTrace(smallest.lines))
  return {
    seed: formatSeed(seed),
    violation: report.violation!,
    events: report.events,
    trace,
    minimized,
    minimizedEvents: smallest.events,
  }
}

async function runSeeds(runner: Runner, job: SeedsJob, send: Send): Promise<void> {
  // One defect fails many seeds. The first of each kind is enough to work from.
  const known = new Set<string>()
  for (const [at, text] of job.seeds.entries()) {
    const seed = parseSeed(text)
    send({ kind: MessageKind.BEGIN, what: `seed ${text}` })
    const report = await runner.runSeed(seed)
    send({ kind: MessageKind.RUN, run: summaryOf(text, report, job.expected?.[at]) })
    if (!report.violation) continue
    const { property, cause } = report.violation
    const failureKind = JSON.stringify([property, cause])
    if (known.has(failureKind)) continue
    known.add(failureKind)
    const failure = await keepFailure(runner, seed, report, job, send)
    send({ kind: MessageKind.FAILURE, failure })
  }
}

async function replay(suites: readonly AnySuite[], path: string, send: Send): Promise<void> {
  const trace = parseTrace(await Bun.file(path).text())
  const { suite, mutant, seed } = trace.subject
  const runner = await openRunner(suiteNamed(suites, suite), mutant)
  try {
    send({ kind: MessageKind.RUN, run: summaryOf(seed, await runner.replay(trace)) })
  } finally {
    runner.close()
  }
}

async function perform(suites: readonly AnySuite[], job: Job, send: Send): Promise<Usage> {
  const started = performance.now()
  if (job.kind === JobKind.REPLAY) {
    await replay(suites, job.path, send)
    const runMs = performance.now() - started
    return { prepareMs: 0, runMs, peakBytes: peakBytes() }
  }
  const runner = await openRunner(suiteNamed(suites, job.suite), job.mutant)
  const prepared = performance.now()
  try {
    await runSeeds(runner, job, send)
  } finally {
    runner.close()
  }
  const runMs = performance.now() - prepared
  return { prepareMs: prepared - started, runMs, peakBytes: peakBytes() }
}

function peakBytes(): number {
  return process.resourceUsage().maxRSS * 1024
}

/** The whole life of a worker process. */
export async function runWorker(suites: readonly AnySuite[], job: Job): Promise<void> {
  const send: Send = (message) => process.send!(message)
  try {
    send({ kind: MessageKind.DONE, usage: await perform(suites, job, send) })
  } catch (error) {
    const detail = (error instanceof Error ? error.stack : undefined) ?? String(error)
    send({ kind: MessageKind.ERROR, detail })
  }
  process.disconnect!()
}
