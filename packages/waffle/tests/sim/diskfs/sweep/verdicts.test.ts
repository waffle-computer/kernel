import { expect, test } from "bun:test"
import { WrongKind } from "./answer-sweep.js"
import { SweptSide } from "./sweep-input.js"
import { casesIn, SweepVerdict, verdictOf, type Case, type Ran } from "./verdicts.js"

const plan = { life: 0, side: SweptSide.DRIVER, call: 3, wrong: { kind: WrongKind.DONE_TWICE } }
const MISSED: Case = { history: "files", plan, call: "driver apply create", wrong: "done twice" }
/** The list of accepted answers has this one. */
const ACCEPTED: Case = { ...MISSED, call: "driver sync" }
const ENDED: Ran = { isComplete: true, failed: undefined, notes: [{ answered: true }] }
/** What a run reports in which nothing can go on any more. */
const DEADLOCK = "world.progress"

const verdict = (tried: Case, ran: Partial<Ran>) => verdictOf(tried, { ...ENDED, ...ran }).verdict

test("a run that ended tells whether a check found the wrong answer", () => {
  expect(verdict(MISSED, { failed: "history.replies" })).toBe(SweepVerdict.CAUGHT)
  expect(verdict(MISSED, {})).toBe(SweepVerdict.MISSED)
  expect(verdict(ACCEPTED, {})).toBe(SweepVerdict.ACCEPTED)
  expect(verdict(MISSED, { notes: [{ answered: false }] })).toBe(SweepVerdict.RIGHT)
})

test("a run in which nothing can go on any more has ended, and catches the wrong answer", () => {
  expect(verdict(MISSED, { failed: DEADLOCK })).toBe(SweepVerdict.CAUGHT)
  // The second of two calls never came back, so nothing says whether it did anything.
  expect(verdict(MISSED, { failed: DEADLOCK, notes: [{ given: true }] })).toBe(SweepVerdict.CAUGHT)
})

test("a run that was stopped at the limit of events proves nothing", () => {
  expect(verdict(MISSED, { isComplete: false })).toBe(SweepVerdict.INCOMPLETE)
  expect(verdict(ACCEPTED, { isComplete: false })).toBe(SweepVerdict.INCOMPLETE)
})

test("a run that failed before its wrong answer was given proves nothing", () => {
  for (const failed of ["history.replies", DEADLOCK]) {
    expect(verdict(MISSED, { failed, notes: [] })).toBe(SweepVerdict.INCOMPLETE)
    expect(verdict(MISSED, { failed, notes: [{ answered: false }] })).toBe(SweepVerdict.INCOMPLETE)
  }
  expect(verdict(ACCEPTED, { notes: [] })).toBe(SweepVerdict.INCOMPLETE)
})

test("a run without a wrong answer has to end before its calls are listed", () => {
  const { life, side, call, wrong } = plan
  const heard = JSON.stringify({ life, side, call, name: "apply create", wrongs: [wrong] })
  const ran: Ran = { ...ENDED, notes: [{ heard }] }
  expect(casesIn("files", ran)).toEqual({ cases: [MISSED] })
  const stopped = casesIn("files", { ...ran, isComplete: false })
  expect(stopped).toEqual({ cases: [], failed: expect.any(String) })
})
