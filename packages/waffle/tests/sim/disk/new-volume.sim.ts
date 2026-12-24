import { expect, test } from "bun:test"
import { prepareSubject, runCase, type Subject } from "../engine.ts"
import {
  firstRecordCut,
  newVolume,
  newVolumeTorn,
  newVolumeWithoutRecord,
  recordWithoutFlush,
} from "./cases.ts"
import { OrderCheck } from "./checks.ts"
import { Known } from "./known.ts"
import { Survival } from "./medium.ts"
import { onlyRecordTooYoung, youngVolumeRefused } from "./mutants.ts"
import { sameFate } from "./order.ts"
import type { DiskInput } from "./scenario.ts"
import { HANG_MS } from "./seed-tests.ts"
import { diskSuite, orderSuite, tornSuites } from "./suite.ts"
import { notesOf, runInput } from "./trace.ts"

/** At every power cut the first so many writes of each flush arrive, or none of a flush that has fewer. */
const firstOnes = (subject: Subject, input: DiskInput, count: number) =>
  runCase(subject, { seed: 0n, input, decisions: sameFate(Survival.FIRST, count) })
/**
 * One write of each flush arrives. Of the first one it is the log, so the first root record is lost. Of the one with the new
 * tree it is a node, so the map is lost. Of the last one it is the second root record, which leads to that map.
 */
const withoutTree = (subject: Subject) =>
  runCase(subject, {
    seed: 0n,
    input: recordWithoutFlush,
    decisions: sameFate(Survival.ONLY, 3),
  })
/** In the first flush with a commit, the contents come before the root record. */
const [CONTENTS, CONTENTS_AND_ROOT] = [1, 2] as const

// When one of the next two is not reached any more, it is repaired. Then take it out of `known.ts`.
test(
  "a new volume whose first root record was cut does not open, which is known",
  async () => {
    const report = await runInput(await prepareSubject(diskSuite), firstRecordCut)
    expect(report.violation).toBeUndefined()
    expect(report.coverage.sometimes[Known.FIRST_RECORD_CUT]).toBeGreaterThan(0)
  },
  HANG_MS,
)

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
    // Every sync fails, so nothing is lost with these pieces of root records.
    const sound = await firstOnes(await prepareSubject(tornSuite), newVolumeWithoutRecord, 1)
    expect(sound.violation).toBeUndefined()
    expect(sound.coverage.sometimes[Known.FIRST_FLUSHES_LOST]).toBeGreaterThan(0)
    // Here they say that all is saved.
    const broken = await prepareSubject(tornSuite, "refused-root-record-counts-as-written")
    const { violation } = await firstOnes(broken, newVolumeWithoutRecord, 1)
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
    const suite = { ...orderSuite, mutants: [onlyRecordTooYoung] }
    const { violation } = await withoutTree(await prepareSubject(suite, onlyRecordTooYoung.name))
    expect(violation?.property).toBe(OrderCheck.OPENS)
  },
  HANG_MS,
)
