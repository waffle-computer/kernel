import { prepareSubject, replayTrace, type Runner, runSeed } from "./run.ts"
import { shrinkFailure } from "./shrink.ts"
import type { Suite } from "./suite.ts"
import { ThreadRunner } from "./threads/runner.ts"
import type { ThreadSuite } from "./threads/suite.ts"

/** The programs of a suite take turns in a `World` and only send messages, or they are threads that share memory. */
export type AnySuite = Suite | ThreadSuite

export async function openRunner(suite: AnySuite, mutant?: string): Promise<Runner> {
  if ("program" in suite) return ThreadRunner.open(suite, mutant)
  const subject = await prepareSubject(suite, mutant)
  return {
    runSeed: (seed) => runSeed(subject, seed),
    async shrink(seed, failure, tried, maxRuns) {
      return (await shrinkFailure(subject, seed, failure, tried, maxRuns)).report
    },
    replay: (trace) => replayTrace(subject, trace),
    close() {},
  }
}
