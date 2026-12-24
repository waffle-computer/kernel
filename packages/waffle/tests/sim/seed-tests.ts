import { expect, test } from "bun:test"
import { isKnown } from "./disk/known.ts"
import { type AnySuite, openRunner, Verdict } from "./engine.ts"

/** Only for a run that hangs. */
export const HANG_MS = 180_000
/** A planted fault that this many seeds do not show is one that the suite does not find. */
const SEEDS_MOST = 2_000

/** The first `count` seeds find nothing. Together they make every check and reach every rare state. */
export function testSeeds(suite: AnySuite, count: number): void {
  test(
    `${count} seeds of ${suite.name} find nothing`,
    async () => {
      const runner = await openRunner(suite)
      const checked = new Set<string>()
      const reached = new Map<string, number>()
      const hashes = new Bun.CryptoHasher("sha256")
      for (let seed = 0; seed < count; seed++) {
        const { verdict, violation, coverage, hash } = await runner.runSeed(BigInt(seed))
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
      runner.close()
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

/** Some seed finds each of these planted faults, with the check that is meant for it. */
export function testFaults(suite: AnySuite, names = suite.mutants.map(({ name }) => name)): void {
  test.each(names)(
    `a seed of ${suite.name} finds %s`,
    async (name) => {
      const runner = await openRunner(suite, name)
      const { caughtBy } = suite.mutants.find((fault) => fault.name === name)!
      const found = new Set<string>()
      for (let seed = 0; seed < SEEDS_MOST && !found.has(caughtBy); seed++) {
        const { violation } = await runner.runSeed(BigInt(seed))
        if (violation) found.add(violation.property)
      }
      runner.close()
      expect(Array.from(found)).toContain(caughtBy)
    },
    HANG_MS,
  )
}
