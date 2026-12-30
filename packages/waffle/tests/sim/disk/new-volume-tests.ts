import { expect, test } from "bun:test"
import { prepareSubject, runCase, type Subject } from "../engine.ts"
import {
  firstRecordCut,
  newVolume,
  newVolumeTorn,
  newVolumeWithoutRecord,
  recordWithoutFlush,
} from "./cases.ts"
import { DiskCheck, OrderCheck } from "./checks.ts"
import { Known } from "./known.ts"
import { Survival } from "./medium.ts"
import { cutNameRefused, shortVolumeRefused, youngVolumeRefused } from "./mutants.ts"
import { fates, sameFate } from "./order.ts"
import type { DiskInput } from "./scenario.ts"
import { HANG_MS } from "../seed-tests.ts"
import type { DiskSuite } from "./suite.ts"
import { notesOf, runInput } from "./trace.ts"

/** At every power cut the first so many writes of each flush arrive, or none of a flush that has fewer. */
const firstOnes = (subject: Subject, input: DiskInput, count: number) =>
  runCase(subject, { seed: 0n, input, decisions: sameFate(Survival.FIRST, count) })
/** Of each flush with so many writes one is lost. Of the one with the new tree that is a part of the tree. */
const withoutTree = (subject: Subject) =>
  runCase(subject, {
    seed: 0n,
    input: recordWithoutFlush,
    decisions: sameFate(Survival.EXCEPT, 2),
  })
/** In the first flush with a commit, the contents come before the root record. */
const [CONTENTS, CONTENTS_AND_ROOT] = [1, 2] as const
/** When so many changes of its length are lost, nothing says how long the file was. */
const LENGTHS_LOST = 2

export function testNewVolume(
  diskSuite: DiskSuite,
  orderSuite: DiskSuite,
  tornSuites: readonly [DiskSuite, DiskSuite],
): void {
  test(
    "a new volume whose first root record was cut in its first word opens",
    async () => {
      expect(
        (await runInput(await prepareSubject(diskSuite), firstRecordCut)).violation,
      ).toBeUndefined()
      const suite = { ...diskSuite, mutants: [cutNameRefused] }
      const { violation } = await runInput(
        await prepareSubject(suite, cutNameRefused.name),
        firstRecordCut,
      )
      expect(violation?.property).toBe(DiskCheck.OPENS)
    },
    HANG_MS,
  )

  // When this is not reached any more, it is repaired. Then take it out of `known.ts`.
  test(
    "a new volume that has only a piece of a root record left does not open, which is known",
    async () => {
      const code = await prepareSubject(orderSuite)
      const report = await firstOnes(code, newVolumeTorn, CONTENTS_AND_ROOT)
      expect(report.violation).toBeUndefined()
      const notes = notesOf(report).map((note) => JSON.stringify(note))
      const answered = notes.findIndex((note) => /sync of state [1-9]\d* answers 0/.test(note))
      expect(answered).toBeGreaterThan(-1)
      // Also when a sync has been answered.
      const last = notes.findLastIndex((note) => note.includes(Known.FIRST_FLUSHES_LOST))
      expect(last).toBeGreaterThan(answered)
    },
    HANG_MS,
  )

  test(
    "a new volume has to open when the disk had a file for certain",
    async () => {
      const [, tornSuite] = tornSuites
      const code = await prepareSubject(tornSuite)
      expect((await firstOnes(code, newVolumeWithoutRecord, CONTENTS)).violation).toBeUndefined()
      const broken = await prepareSubject(tornSuite, "refused-root-record-counts-as-written")
      const { violation, coverage } = await firstOnes(broken, newVolumeWithoutRecord, CONTENTS)
      // The same volume is excused after each sync until no power cut can take the file any more.
      expect(coverage.sometimes[Known.FIRST_FLUSHES_LOST]).toBeGreaterThan(0)
      expect(violation?.property).toBe(OrderCheck.OPENS)
    },
    HANG_MS,
  )

  test(
    "a new volume that has had a whole root record for certain has to open",
    async () => {
      const suite = {
        ...orderSuite,
        mutants: [{ ...youngVolumeRefused, caughtBy: OrderCheck.OPENS }],
      }
      const code = await prepareSubject(suite)
      expect((await firstOnes(code, newVolume, CONTENTS)).violation).toBeUndefined()
      const broken = await prepareSubject(suite, youngVolumeRefused.name)
      const { violation } = await firstOnes(broken, newVolume, CONTENTS)
      expect(violation?.property).toBe(OrderCheck.OPENS)
      expect(violation?.detail).toContain("both root records")
    },
    HANG_MS,
  )

  test(
    "a new volume whose first root record had no flush when its tab ended opens after a power cut",
    async () => {
      expect((await withoutTree(await prepareSubject(orderSuite))).violation).toBeUndefined()
      // The record that leads to the new tree counts as arrived before that tree does.
      const broken = await prepareSubject(orderSuite, "second-record-at-once")
      const { violation } = await withoutTree(broken)
      expect(violation?.property).toBe(OrderCheck.OPENS)
    },
    HANG_MS,
  )

  // Only about one seed in five hundred comes to this.
  test(
    "a new volume that has lost its length with its root records opens",
    async () => {
      const suite = { ...orderSuite, mutants: [shortVolumeRefused] }
      const withoutLength = (subject: Subject) =>
        runCase(subject, {
          seed: 0n,
          input: newVolume,
          decisions: fates([Survival.FIRST, CONTENTS, LENGTHS_LOST], [Survival.NONE, 0]),
        })
      expect((await withoutLength(await prepareSubject(suite))).violation).toBeUndefined()
      const broken = await prepareSubject(suite, shortVolumeRefused.name)
      const { violation } = await withoutLength(broken)
      expect(violation?.property).toBe(OrderCheck.OPENS)
      expect(violation?.detail).toContain("this file is not a volume")
    },
    HANG_MS,
  )
}
