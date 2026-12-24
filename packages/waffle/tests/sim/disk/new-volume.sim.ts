import { expect, test } from "bun:test"
import { prepareSubject, runCase, type Subject } from "../engine.ts"
import { firstRecordCut, newVolume, newVolumeTorn, recordWithoutFlush } from "./cases.ts"
import { OrderCheck } from "./checks.ts"
import { Known } from "./known.ts"
import { Survival } from "./medium.ts"
import { youngVolumeRefused } from "./mutants.ts"
import { sameFate } from "./order.ts"
import { repair } from "./repair.ts"
import type { DiskInput } from "./scenario.ts"
import { HANG_MS } from "./seed-tests.ts"
import { diskSuite, orderSuite } from "./suite.ts"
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

// This one is not in `known.ts`: no run goes on past it. When it fails, the volume is repaired, and `repair.ts` says what to do.
test(
  "a new volume whose first root record had no flush when its tab ended opens only with the repair",
  async () => {
    const { violation } = await withoutTree(await prepareSubject(orderSuite))
    expect(violation?.property).toBe(OrderCheck.OPENS)
    const suite = { ...orderSuite, mutants: [{ ...repair, caughtBy: OrderCheck.OPENS }] }
    const repaired = await prepareSubject(suite, repair.name)
    expect((await withoutTree(repaired)).violation).toBeUndefined()
  },
  HANG_MS,
)
