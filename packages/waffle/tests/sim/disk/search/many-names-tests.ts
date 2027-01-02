import { expect, test } from "bun:test"
import { type Decisions, prepareSubject, runCase, type Suite } from "../../engine.ts"
import { HANG_MS, testFaults, testSeeds } from "../../seed-tests.ts"
import { tableStays } from "../../rust/name-faults.ts"
import { NamesWitness } from "./checks.ts"
import type { ManyNamesInput } from "./many-names-input.ts"
import { cutAt, falseLacks, namesCases, removeLarge } from "./many-names-cases.ts"
import { HAS_CHANGES, LEFT_OUT } from "./many-names-notes.ts"

const SEEDS = 300
/** What the driver notes of a call that fails. */
const FAILED = /: -\d+$/
/** Which of the changes since the last sync the disk has after a power cut, and how many there were. */
const AFTER_CUT = new RegExp(`^${HAS_CHANGES} (\\d+) of (\\d+)$`)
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
/** What a save has written only in part. All changes came before it, so the disk has all of them or none. */
const halves = (lines: readonly string[]): readonly string[] =>
  notesIn(lines).filter((note) => {
    const [, changes, all] = AFTER_CUT.exec(note) ?? []
    return changes !== "0" && changes !== all
  })

export function testManyNames(suite: Suite<ManyNamesInput>): void {
  testSeeds(suite, SEEDS)
  testFaults(
    suite,
    suite.mutants.map(({ name }) => name).filter((name) => name !== tableStays.name),
  )
  test(
    "the core stops before freeing a row that still owns a table",
    async () => {
      const subject = await prepareSubject(suite, tableStays.name)
      const { input } = removeLarge
      const { violation } = await runCase(subject, { seed: 0n, input, decisions: always(0) })
      expect(violation?.property).toBe(tableStays.caughtBy)
      expect(violation?.cause).toBe(tableStays.expectedCause)
    },
    HANG_MS,
  )
  test.each(namesCases.map((one) => [one.name, one] as const))(
    "%s",
    async (_, { input, fails, reaches }) => {
      const subject = await prepareSubject(suite)
      const { violation, lines, coverage } = await runCase(subject, {
        seed: 0n,
        input,
        decisions: always(0),
      })
      expect(violation).toBeUndefined()
      const notes = notesIn(lines)
      expect(notes.filter((note) => FAILED.test(note))).toEqual([...fails])
      // What nobody did, or what didn't come about, says nothing.
      expect(notes.filter((note) => note.startsWith(LEFT_OUT))).toEqual([])
      expect(Object.keys(coverage.sometimes)).toEqual(expect.arrayContaining([...reaches]))
    },
    HANG_MS,
  )
  test.each(falseLacks.map(([fault, input]) => [fault.name, fault, input] as const))(
    "%s while the other call waits for a name in a large folder",
    async (name, { caughtBy }, input) => {
      const run = { seed: 0n, input, decisions: always(0) }
      expect((await runCase(await prepareSubject(suite), run)).violation).toBeUndefined()
      const { violation } = await runCase(await prepareSubject(suite, name), run)
      expect(violation?.property).toBe(caughtBy)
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
        const { violation, coverage, lines } = await runCase(subject, run)
        const found = { cuts, violation, halves: halves(lines) }
        expect(found).toEqual({ cuts, violation: undefined, halves: [] })
        isCut = NamesWitness.CUT_IN_SAVE in coverage.sometimes
      }
      // The last one was after the save.
      expect(cuts).toBeGreaterThan(1)
    },
    HANG_MS,
  )
}
