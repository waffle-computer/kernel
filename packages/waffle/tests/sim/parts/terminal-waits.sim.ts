import { expect, test } from "bun:test"
import { PropertyLedger } from "../engine.ts"
import { Seen } from "../lock/watch.ts"
import { Happened } from "../threads.ts"
import { Called } from "./calls.ts"
import { wakeWordOf } from "./tables.ts"
import { Changed } from "./terminal/changed.ts"
import { testDroppedLine } from "./terminal/dropped-line-tests.ts"
import { SOON } from "./terminal/idle.ts"
import { testLateWakes } from "./terminal/late-wake-tests.ts"
import { News } from "./terminal/news.ts"
import { actorFor, FIRST_PROGRAM, N, PAGE, Saw } from "./terminal/plan.ts"
import { TerminalProperty } from "./terminal/properties.ts"
import { terminal } from "./terminal/suite.ts"
import { slotOf } from "./terminal/tables.ts"

testDroppedLine(terminal)
testLateWakes(terminal)

const LATE = 2 * SOON
const [OTHER, PROGRAM] = [actorFor(1), actorFor(0)] as const
const BIT = 1 << slotOf(0)
/** The reader sleeps on its list from the beginning. Answers whether the rule complains when it looks again at `at`. */
function complains(at: number, story: (news: News, note: typeof noteAt) => void): boolean {
  const rules = new PropertyLedger()
  const news = new News(rules, 0)
  news.add(noteAt(PROGRAM, Saw.WAITING, 0, 0, BIT))
  news.waits()
  story(news, noteAt)
  news.tries(noteAt(PROGRAM, N.READS, at), false)
  return rules.violation?.property === TerminalProperty.GOES_ON
}
const noteAt = (actor: number, kind: number, at: number, a = 0, b = 0) => ({
  actor,
  kind,
  a,
  b,
  d: 0,
  step: 0,
  at,
})
const keysBy = (actor: number, at = 0) => new Changed(actor, 0, at, new Map())

test("the time of whoever has to tell the reader does not count, and that of others does", () => {
  const heldBy = (who: number) =>
    complains(LATE, (news, note) => {
      news.add(note(PROGRAM, Called.SLEEPS, 0))
      // These keys are thrown away before the lock is given back.
      news.comes(keysBy(OTHER))
      news.forgets()
      news.unlocks(OTHER)
      news.comes(keysBy(PAGE))
      news.add(note(who, Happened.HELD, 0, LATE))
    })
  expect(heldBy(PAGE)).toBe(false)
  expect(heldBy(OTHER)).toBe(true)
})

test("a reader that waits for the lock before it sleeps is late only from its sleep on", () => {
  const sleepsAt = (asleep: number) =>
    complains(LATE, (news, note) => {
      news.add(note(PROGRAM, Seen.SLEEPS, 0))
      news.comes(keysBy(PAGE))
      news.add(note(PROGRAM, Called.SLEEPS, asleep))
    })
  expect(sleepsAt(LATE)).toBe(false)
  expect(sleepsAt(0)).toBe(true)
})

const OWN_WORD = wakeWordOf({ worker: PROGRAM - FIRST_PROGRAM })

test("keys that somebody leaves without a word stay late, whoever has to tell the reader after that", () => {
  const heldFor = (ms: number, at = LATE) =>
    complains(at + ms, (news, note) => {
      news.add(note(PROGRAM, Called.SLEEPS, 0))
      news.comes(keysBy(PAGE))
      news.unlocks(PAGE)
      news.add(note(OTHER, Happened.HELD, 0, LATE))
      news.comes(keysBy(PAGE, at))
      if (ms > 0) news.add(note(PAGE, Happened.HELD, at, ms))
      news.add(note(PAGE, Saw.WAITING, at + ms, BIT, 0))
      news.unlocks(PAGE)
    })
  expect(heldFor(0)).toBe(true)
  expect(heldFor(LATE)).toBe(true)
  expect(heldFor(LATE, SOON)).toBe(false)
})

test("a reader that was told is late when it sleeps on, for whichever word", () => {
  const asleepFor = (word: number) =>
    complains(LATE, (news, note) => {
      news.add(note(PROGRAM, Called.SLEEPS, 0, word))
      news.comes(keysBy(PAGE))
      news.add(note(PAGE, Saw.WAITING, 0, BIT, 0))
      news.unlocks(PAGE)
      news.add(note(PAGE, Saw.WOKEN, 0, OWN_WORD))
      // It has nothing more to do with the reader.
      news.add(note(PAGE, Happened.HELD, 0, LATE))
    })
  expect(asleepFor(OWN_WORD)).toBe(true)
  expect(asleepFor(OWN_WORD + 1)).toBe(true)
})

test("whoever has to tell the reader may be held up until it does so, or goes on without that", () => {
  const heldAfter = (kind: number | undefined) =>
    complains(LATE, (news, note) => {
      news.comes(keysBy(PAGE))
      news.add(note(PAGE, Saw.WAITING, 0, BIT, 0))
      news.unlocks(PAGE)
      if (kind !== undefined) news.add(note(PAGE, kind, 0))
      news.add(note(PAGE, Happened.HELD, 0, LATE))
    })
  expect(heldAfter(undefined)).toBe(false)
  // It serves what others have noted, and wakes the reader after that.
  expect(heldAfter(Seen.LOCK)).toBe(false)
  expect(heldAfter(N.TYPES)).toBe(true)
  expect(heldAfter(Called.SLEEPS)).toBe(true)
})

test("a burial excuses only the time since the end of whoever had to tell the reader", () => {
  const endsAt = (end: number) =>
    complains(2 * LATE, (news, note) => {
      news.comes(keysBy(OTHER))
      news.add(note(OTHER, Happened.DIED, end))
      news.add(note(PAGE, N.BURIED, 2 * LATE, OTHER - FIRST_PROGRAM))
    })
  expect(endsAt(0)).toBe(false)
  expect(endsAt(LATE)).toBe(true)
})

test("pauses at the same time count once", () => {
  const looksAt = (at: number) =>
    complains(at, (news, note) => {
      news.comes(keysBy(PAGE))
      news.add(note(PAGE, Happened.HELD, 0, LATE))
      news.add(note(PROGRAM, Happened.HELD, 0, LATE))
    })
  expect(looksAt(LATE)).toBe(false)
  expect(looksAt(2 * LATE)).toBe(true)
})
