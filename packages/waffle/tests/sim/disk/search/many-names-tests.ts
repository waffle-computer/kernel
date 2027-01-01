import { expect, test } from "bun:test"
import { type Decisions, prepareSubject, runCase, type Suite } from "../../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../../seed-tests.ts"
import { NamesWitness } from "./checks.ts"
import type { ManyNamesInput } from "./many-names-input.ts"
import { cutAt, namesCases } from "./many-names-cases.ts"

const SEEDS = 300
/** What the driver notes of a call that fails. */
const FAILED = /: -\d+$/
/** A power cut leaves everything that was written, or only what was flushed. */
const LEFT = [
  ["everything", 0],
  ["only what was flushed", 1],
] as const

const always = (answer: number): Decisions => ({ pick: (_, count) => Math.min(answer, count - 1) })
const notesIn = (lines: readonly string[]): readonly string[] =>
  lines
    .flatMap((line) => (JSON.parse(line) as { readonly notes?: readonly unknown[] }).notes ?? [])
    .filter((note) => typeof note === "string")

export function testManyNames(suite: Suite<ManyNamesInput>): void {
  testSeeds(suite, SEEDS)
  testFaults(suite)
  test.each(namesCases.map((one) => [one.name, one] as const))(
    "%s",
    async (_, { input, fails }) => {
      const subject = await prepareSubject(suite)
      const { violation, lines } = await runCase(subject, {
        seed: 0n,
        input,
        decisions: always(0),
      })
      expect(violation).toBeUndefined()
      expect(notesIn(lines).filter((note) => FAILED.test(note))).toEqual([...fails])
    },
    HANG_MS,
  )
  test.each(LEFT)(
    "the power goes at every step of a save while names leave, and the disk has %s",
    async (_, left) => {
      const subject = await prepareSubject(suite)
      let cuts = 0
      for (let isCut = true; isCut; cuts++) {
        const run = { seed: 0n, input: cutAt(cuts), decisions: always(left) }
        const { violation, coverage } = await runCase(subject, run)
        expect({ cuts, violation }).toEqual({ cuts, violation: undefined })
        isCut = NamesWitness.CUT_IN_SAVE in coverage.sometimes
      }
      // The last one was after the save.
      expect(cuts).toBeGreaterThan(1)
    },
    HANG_MS,
  )
}
