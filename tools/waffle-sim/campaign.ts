import { canonical, sha256 } from "./canonical.ts"
import type { Counts } from "./properties.ts"
import { formatSeed, type Seed } from "./random.ts"
import { JobKind, type FailureSummary, type RunSummary, type Usage } from "./shard.ts"
import type { AnySuite } from "./runner.ts"
import { MAX_SHRINK_RUNS } from "./shrink.ts"
import { Verdict } from "./trace.ts"
import { runInWorker, type WorkerResult } from "./worker-process.ts"

export interface CampaignOptions {
  /** The program that workers run: it calls `main` with the same suites. */
  readonly main: string
  readonly suite: AnySuite
  readonly mutant?: string
  readonly seeds: readonly Seed[]
  /** How many processes share the seeds. It never changes a result. */
  readonly jobs: number
  readonly out: string
  /** One seed alone cannot reach every rare state, so only a campaign has to. */
  readonly requireCoverage: boolean
  readonly stallMs?: number
  readonly maxShrinkRuns?: number
}

export interface CampaignReport {
  readonly runs: readonly RunSummary[]
  readonly failures: readonly FailureSummary[]
  /** Hash over every seed and the hash of its trace. */
  readonly hash: string
  /** The seeds that reached each rare state first. */
  readonly witnesses: ReadonlyMap<string, string>
  /** States that the suite does not ask for, and how many seeds reached each. A suite can note a fault that way that is known. */
  readonly unasked: ReadonlyMap<string, number>
  readonly usages: readonly Usage[]
  /** Processes and seeds that did not get to their end, and failures that no other process could repeat. Then the rest proves nothing, not even about a planted fault. */
  readonly unfinished: readonly string[]
  /** Why the campaign does not pass. Empty when it does. */
  readonly problems: readonly string[]
}

function shareOf(seeds: readonly Seed[], shard: number, jobs: number): readonly string[] {
  return seeds.filter((_, index) => index % jobs === shard).map(formatSeed)
}

function hits(counts: Counts, name: string): number {
  return counts[name] ?? 0
}

function firstWitness(runs: readonly RunSummary[], property: string): string | undefined {
  return runs.find(({ coverage }) => hits(coverage.sometimes, property) > 0)?.seed
}

function unaskedStates(
  { sometimes }: AnySuite,
  runs: readonly RunSummary[],
): ReadonlyMap<string, number> {
  const seeds = new Map<string, number>()
  const names = runs.flatMap(({ coverage }) => Object.keys(coverage.sometimes))
  for (const name of names.filter((name) => !sometimes.includes(name)).toSorted())
    seeds.set(name, (seeds.get(name) ?? 0) + 1)
  return seeds
}

function workerProblems(results: readonly WorkerResult[]): readonly string[] {
  return results.flatMap(({ problem }, index) =>
    problem === undefined ? [] : [`share ${index + 1} of ${results.length}: ${problem}`],
  )
}

/** A seed without a verdict proves nothing, with or without a defect in the code. */
function unfinishedSeeds(
  { seeds }: CampaignOptions,
  runs: readonly RunSummary[],
): readonly string[] {
  const missing = seeds.length - runs.length
  const incomplete = runs.filter(({ verdict }) => verdict === Verdict.INCOMPLETE)
  return (missing > 0 ? [`${missing} of ${seeds.length} seeds did not run`] : []).concat(
    incomplete.map(({ seed, events }) => `seed ${seed} was still going after ${events} events`),
  )
}

/** The declared checks and states no seed reached. A defect may end every run before them. */
function coverageGaps(
  { suite, mutant, requireCoverage }: CampaignOptions,
  runs: readonly RunSummary[],
): readonly string[] {
  if (!requireCoverage || mutant !== undefined) return []
  const unchecked = suite.always.filter(
    (name) => !runs.some(({ coverage }) => hits(coverage.always, name) > 0),
  )
  const unseen = suite.sometimes.filter((name) => firstWitness(runs, name) === undefined)
  return unchecked
    .map((name) => `${name} was never checked`)
    .concat(unseen.map((name) => `${name} was never reached`))
}

/** A defect has to be found by the check meant for it. Another failure hides it. */
function mutantProblems(caughtBy: string, failures: readonly FailureSummary[]): readonly string[] {
  const others = failures.filter(({ violation }) => violation.property !== caughtBy)
  if (failures.length === 0) return [`${caughtBy} did not catch the mutant`]
  return others.map(({ seed, violation }) => `seed ${seed} failed ${violation.property} instead`)
}

/** A minimized trace is only worth keeping if another process gets the same bytes from it. */
async function checkMinimized(
  options: CampaignOptions,
  failures: readonly FailureSummary[],
): Promise<readonly string[]> {
  const { main, stallMs } = options
  const results = await Promise.all(
    failures.map(({ minimized }) =>
      runInWorker(main, { kind: JobKind.REPLAY, path: minimized }, stallMs),
    ),
  )
  return results.flatMap(({ problem }, index) =>
    problem === undefined ? [] : [`${failures[index]!.minimized} does not replay: ${problem}`],
  )
}

/** Shares may each have kept the same failure. The lowest seed stands for it. */
function distinct(failures: readonly FailureSummary[]): readonly FailureSummary[] {
  const kinds = new Map<string, FailureSummary>()
  for (const failure of failures) {
    const { property, cause } = failure.violation
    const kind = JSON.stringify([property, cause])
    if (!kinds.has(kind)) kinds.set(kind, failure)
  }
  return Array.from(kinds.values())
}

function bySeed(a: { readonly seed: string }, b: { readonly seed: string }): number {
  return a.seed < b.seed ? -1 : 1
}

export async function runCampaign(options: CampaignOptions): Promise<CampaignReport> {
  const { main, suite, mutant, seeds, out, stallMs, maxShrinkRuns = MAX_SHRINK_RUNS } = options
  const jobs = Math.min(options.jobs, seeds.length)
  const results = await Promise.all(
    Array.from({ length: jobs }, (_, shard) => {
      const share = shareOf(seeds, shard, jobs)
      const work = { suite: suite.name, mutant, seeds: share, out, maxShrinkRuns }
      return runInWorker(main, { kind: JobKind.SEEDS, ...work }, stallMs)
    }),
  )
  const runs = results.flatMap((result) => result.runs).toSorted(bySeed)
  const failures = distinct(results.flatMap((result) => result.failures).toSorted(bySeed))
  const caughtBy = suite.mutants.find(({ name }) => name === mutant)?.caughtBy
  const verdictProblems =
    caughtBy === undefined
      ? failures.map(({ seed, violation }) => `seed ${seed} failed ${violation.property}`)
      : mutantProblems(caughtBy, failures)
  const unfinished = workerProblems(results).concat(
    unfinishedSeeds(options, runs),
    await checkMinimized(options, failures),
  )
  const witnesses = suite.sometimes.map((name) => [name, firstWitness(runs, name) ?? ""] as const)
  return {
    runs,
    failures,
    witnesses: new Map(witnesses),
    unasked: unaskedStates(suite, runs),
    hash: sha256(runs.map(({ seed, hash }) => `${seed} ${hash}\n`).join("")),
    usages: results.flatMap(({ usage }) => usage ?? []),
    unfinished,
    problems: unfinished.concat(verdictProblems, coverageGaps(options, runs)),
  }
}

/**
 * Why `repeated`, which ran the last seeds of `all` in other processes, does not confirm them. A
 * share that failed after its last trace has the right bytes and still proves nothing.
 */
export function repeatProblems(all: CampaignReport, repeated: CampaignReport): readonly string[] {
  const seeds = new Map(all.runs.map((run) => [run.seed, canonical(run)]))
  const changed = repeated.runs.filter((run) => seeds.get(run.seed) !== canonical(run))
  return all.problems
    .concat(repeated.problems)
    .concat(changed.map(({ seed }) => `seed ${seed} gave another trace the second time`))
}
