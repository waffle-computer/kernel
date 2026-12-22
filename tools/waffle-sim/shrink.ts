import fc from "fast-check"
import { OverrideDecisions, overridesOf, type Override } from "./decisions.ts"
import { sameFailure } from "./properties.ts"
import type { Seed } from "./random.ts"
import { runCase, type RunReport, type Subject } from "./run.ts"
import { parseTrace } from "./trace.ts"

/** Counted in runs, so that the same failure always shrinks to the same case. */
export const MAX_SHRINK_RUNS = 2_000

export interface Shrunk {
  readonly input: unknown
  readonly report: RunReport
  /** How many smaller cases were tried. */
  readonly runs: number
}

/**
 * Look for a smaller input and a plainer schedule that still fail in the same way. Everything left
 * out of the overrides takes its plainest answer, so each candidate is a legal run.
 */
export async function shrinkFailure(
  subject: Subject,
  seed: Seed,
  failure: RunReport,
  /** Called after each smaller case, since a whole search can take minutes. */
  tried: () => void,
  maxRuns = MAX_SHRINK_RUNS,
): Promise<Shrunk> {
  const trace = parseTrace(failure.lines.join("\n"))
  const { input } = trace.subject
  const overrides = overridesOf(trace.picks)
  let best: Shrunk = { input, report: failure, runs: 0 }
  let runs = 0
  const spent = Promise.withResolvers<void>()
  const stillFails = async (candidate: unknown, kept: readonly Override[]): Promise<boolean> => {
    if (runs >= maxRuns) {
      spent.resolve()
      return new Promise<never>(() => {})
    }
    runs += 1
    const decisions = new OverrideDecisions(kept)
    const report = await runCase(subject, { seed, input: candidate, decisions })
    tried()
    if (!sameFailure(report.violation, failure.violation)) return false
    best = { input: candidate, report, runs }
    return true
  }
  const property = fc.asyncProperty(
    subject.suite.input,
    fc.subarray(overrides.slice()),
    async (candidate, kept) => !(await stillFails(candidate, kept)),
  )
  // Without a run of its own fast-check only takes the example, and shrinks it. It has no way to stop
  // early, and only to list the smaller cases of a long trace takes minutes: leave it waiting.
  const search = fc.check(property, { examples: [[input, overrides.slice()]], numRuns: 1 })
  await Promise.race([search, spent.promise])
  return { ...best, runs }
}
