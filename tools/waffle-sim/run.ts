import { canonical } from "./canonical.ts"
import { RecordedDecisions, SeededDecisions, type Decisions } from "./decisions.ts"
import type { Coverage, Violation } from "./properties.ts"
import { formatSeed, parseSeed, type Seed } from "./random.ts"
import { inputOf, type PreparedSuite, type Suite, type SuiteMutant } from "./suite.ts"
import { TraceWriter, type RecordedTrace, type Verdict } from "./trace.ts"
import { World } from "./world.ts"

/** A suite with its programs built, with or without a defect. */
export interface Subject {
  readonly suite: Suite
  readonly prepared: PreparedSuite
  readonly mutant: string | undefined
}

/** What decides a run, apart from the code. */
export interface RunCase {
  readonly seed: Seed
  readonly input: unknown
  readonly decisions: Decisions
  /** The lines of an earlier run that this one has to repeat. */
  readonly expected?: readonly string[]
}

export interface RunReport {
  readonly verdict: Verdict
  readonly violation: Violation | undefined
  readonly coverage: Coverage
  readonly events: number
  readonly lines: readonly string[]
  readonly hash: string
}

/** A suite of either kind that is built, with or without a defect. */
export interface Runner {
  runSeed(seed: Seed): Promise<RunReport>
  /** The smallest case that fails in the same way as the run of `seed`. `tried` is called after each one. */
  shrink(seed: Seed, failure: RunReport, tried: () => void, maxRuns: number): Promise<RunReport>
  /** Rejects with `ReplayDivergence` at the first difference. */
  replay(trace: RecordedTrace): Promise<RunReport>
  close(): void
}

/** The defect that has this name, if one is asked for. */
export function mutantNamed(
  { name: suite, mutants }: Pick<Suite, "name" | "mutants">,
  wanted: string | undefined,
): SuiteMutant | undefined {
  const mutant = mutants.find(({ name }) => name === wanted)
  if (wanted === undefined || mutant) return mutant
  const known = mutants.map(({ name }) => name).join(", ")
  throw new Error(`Suite ${suite} has no mutant ${wanted}, only: ${known}`)
}

export async function prepareSubject(suite: Suite, mutantName?: string): Promise<Subject> {
  const mutant = mutantNamed(suite, mutantName)
  return { suite, prepared: await suite.prepare(mutant), mutant: mutantName }
}

/**
 * What a replay would read back from the trace. As JSON first, since the trace writes an object that
 * the input holds twice only once.
 */
function inputInTrace(input: unknown): unknown {
  return JSON.parse(canonical(JSON.parse(JSON.stringify(input))))
}

export async function runCase(subject: Subject, runCase: RunCase): Promise<RunReport> {
  const { suite, prepared, mutant } = subject
  const { seed, decisions, expected } = runCase
  const input = inputInTrace(runCase.input)
  const trace = new TraceWriter(expected)
  const build = prepared.fingerprint
  trace.begin({ suite: suite.name, seed: formatSeed(seed), mutant, input, build })
  const world = new World({ seed, decisions, trace, delays: suite.delays })
  const verdict = await world.run(() => prepared.run(world, input))
  const { violation } = world.properties
  const coverage = world.properties.coverage()
  return {
    verdict,
    violation,
    coverage,
    events: world.eventCount,
    lines: trace.lines,
    hash: trace.hash(),
  }
}

export function runSeed(subject: Subject, seed: Seed): Promise<RunReport> {
  const input = inputOf(subject.suite, seed)
  return runCase(subject, { seed, input, decisions: new SeededDecisions(seed) })
}

/** Repeat a recorded run. Rejects with `ReplayDivergence` at the first difference. */
export async function replayTrace(subject: Subject, trace: RecordedTrace): Promise<RunReport> {
  const decisions = new RecordedDecisions(trace.picks)
  const { seed, input } = trace.subject
  const expected = trace.lines
  const report = await runCase(subject, { seed: parseSeed(seed), input, decisions, expected })
  decisions.assertUsed()
  return report
}
