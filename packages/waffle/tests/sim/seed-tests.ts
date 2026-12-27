import { expect, test } from "bun:test"
import { isKnown } from "./known.ts"
import { type AnySuite, openRunner, type RunReport, type SuiteMutant, Verdict } from "./engine.ts"

/** Only for a run that hangs. */
export const HANG_MS = 180_000
/** A planted fault that this many seeds do not show is one that the suite does not find, unless the suite says otherwise. */
const SEEDS_MOST = 2_000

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

/** The first `count` seeds find nothing. Together they make every check and reach every rare state. */
export function testSeeds(suite: AnySuite, count: number): void {
  test(
    `${count} seeds of ${suite.name} find nothing`,
    async () => {
      const checked = new Set<string>()
      const reached = new Map<string, number>()
      const hashes = new Bun.CryptoHasher("sha256")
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
          hashes.update(hash)
        }
      })
      // The same on every machine.
      console.log(`${suite.name}: ${count} seeds, hash ${hashes.digest("hex")}`)
      for (const [name, seeds] of Array.from(reached).filter(([name]) => isKnown(name)))
        console.log(`  met ${name} with ${seeds} of them`)
      expect(suite.always.filter((name) => !checked.has(name))).toEqual([])
      expect(suite.sometimes.filter((name) => !reached.has(name))).toEqual([])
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
