import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isKnown } from "./known.ts"
import {
  type AnySuite,
  differenceOf,
  JobKind,
  openRunner,
  type RunReport,
  type RunSummary,
  runInWorker,
  type SuiteMutant,
  Verdict,
} from "./engine.ts"

/** Only for a run that hangs. */
export const HANG_MS = 360_000
/** A planted fault that this many seeds do not show is one that the suite does not find, unless the suite says otherwise. */
const SEEDS_MOST = 2_000
/** One in so many of the seeds runs once more in a process of its own, but not more than these. A seed of some suites takes seconds. */
const [ONE_AGAIN_IN, AGAIN_MOST] = [10, 60] as const
const MAIN = join(import.meta.dir, "main.ts")

/** Threads of a suite that failed would go on beside the next one. */
async function withRunner(
  suite: AnySuite,
  fault: string | undefined,
  use: (runSeed: (seed: number) => Promise<RunReport>) => Promise<void>,
): Promise<void> {
  const runner = await openRunner(suite, fault)
  try {
    await use((seed) => runner.runSeed(BigInt(seed)))
  } finally {
    runner.close()
  }
}

/** The hash of each of these runs in another process, where a command has started them and not a test. */
async function hashesElsewhere(
  suite: AnySuite,
  hashes: readonly string[],
): Promise<readonly string[]> {
  // A run that fails there, and did not here, leaves its trace.
  const out = await mkdtemp(join(tmpdir(), "waffle-sim-"))
  try {
    const { runs, problem } = await runInWorker(MAIN, {
      kind: JobKind.SEEDS,
      suite: suite.name,
      mutant: undefined,
      seeds: Array.from(hashes, (_, seed) => String(seed)),
      out,
      maxShrinkRuns: 0,
      expected: hashes,
    })
    expect(problem).toBeUndefined()
    for (const run of runs) if (run.lines) await showDifference(suite, run, hashes)
    return runs.map(({ hash }) => hash)
  } finally {
    await rm(out, { recursive: true, force: true })
  }
}

/** It may take thousands of processes to see that difference again, so all of it goes to the test's output. */
async function showDifference(
  suite: AnySuite,
  { seed, hash, lines = [] }: RunSummary,
  hashes: readonly string[],
): Promise<void> {
  await withRunner(suite, undefined, async (runSeed) => {
    // The first run kept only its hash. When this one has another, this process doesn't repeat it either.
    const again = await runSeed(Number(seed))
    const { line, before, here, elsewhere } = differenceOf(again.lines, lines)
    const shown = [
      `${suite.name}: seed ${seed} is another run in another process`,
      `hash here: ${hashes[Number(seed)]}`,
      `hash here, once more: ${again.hash}`,
      `hash in the other process: ${hash}`,
      `first line that differs: ${line} (of ${again.lines.length} here, ${lines.length} there)`,
      "the same in both, before it:",
      ...before,
      "here:",
      ...here,
      "in the other process:",
      ...elsewhere,
    ]
    console.log(shown.join("\n"))
  })
}

/**
 * The first `count` seeds find nothing. Together they make every check and reach every rare state.
 * Another process gets the same from the first of them.
 */
export function testSeeds(suite: AnySuite, count: number): void {
  test(
    `${count} seeds of ${suite.name} find nothing`,
    async () => {
      const checked = new Set<string>()
      const reached = new Map<string, number>()
      const hashes: string[] = []
      await withRunner(suite, undefined, async (runSeed) => {
        for (let seed = 0; seed < count; seed++) {
          const { verdict, violation, coverage, hash } = await runSeed(seed)
          const again = `bun run sim --suite ${suite.name} --seed ${seed}`
          expect({ again, verdict, violation }).toEqual({
            again,
            verdict: Verdict.PASSED,
            violation: undefined,
          })
          for (const name of Object.keys(coverage.always)) checked.add(name)
          for (const name of Object.keys(coverage.sometimes))
            reached.set(name, (reached.get(name) ?? 0) + 1)
          hashes.push(hash)
        }
      })
      // The same on every machine.
      const all = new Bun.CryptoHasher("sha256").update(hashes.join("")).digest("hex")
      console.log(`${suite.name}: ${count} seeds, hash ${all}`)
      for (const [name, seeds] of Array.from(reached).filter(([name]) => isKnown(name)))
        console.log(`  met ${name} with ${seeds} of them`)
      expect(suite.always.filter((name) => !checked.has(name))).toEqual([])
      expect(suite.sometimes.filter((name) => !reached.has(name))).toEqual([])
      const again = hashes.slice(0, Math.min(Math.ceil(count / ONE_AGAIN_IN), AGAIN_MOST))
      expect(await hashesElsewhere(suite, again)).toEqual(again)
    },
    HANG_MS,
  )
}

/** When several errors break the same rule, require the cause that identifies this fault. */
export interface SeedFault extends SuiteMutant {
  readonly expectedCause?: string
}

/**
 * Some seed finds each of these planted faults, with the check that is meant for it.
 * `from` is a seed that finds a rare one, so that the test is short. The search goes on after it when it no longer does.
 */
export function testFaults(
  suite: AnySuite,
  names: readonly string[] = suite.mutants.map(({ name }) => name),
  most = SEEDS_MOST,
  from = 0,
): void {
  test.each(names)(
    `a seed of ${suite.name} finds %s`,
    async (name) => {
      const fault: SeedFault = suite.mutants.find((one) => one.name === name)!
      const { caughtBy, expectedCause } = fault
      const found = new Map<string, string>()
      await withRunner(suite, name, async (runSeed) => {
        for (let seed = from; seed < from + most && !found.has(caughtBy); seed++) {
          const { violation } = await runSeed(seed)
          if (violation) found.set(violation.property, violation.cause)
        }
      })
      expect(Array.from(found.keys())).toContain(caughtBy)
      if (expectedCause !== undefined) expect(found.get(caughtBy)).toBe(expectedCause)
    },
    HANG_MS,
  )
}
