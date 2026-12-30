import { expect, test } from "bun:test"
import { PropertyLedger } from "../engine.ts"
import { Seen } from "../lock/watch.ts"
import { Happened } from "../threads.ts"
import { Called } from "./calls.ts"
import { Changed } from "./terminal/changed.ts"
import { testDroppedLine } from "./terminal/dropped-line-tests.ts"
import { SOON } from "./terminal/idle.ts"
import { News } from "./terminal/news.ts"
import { actorFor, N, PAGE, Saw } from "./terminal/plan.ts"
import { TerminalProperty } from "./terminal/properties.ts"
import { terminal } from "./terminal/suite.ts"
import { slotOf } from "./terminal/tables.ts"

testDroppedLine(terminal)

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
const keysBy = (actor: number) => new Changed(actor, 0, 0, new Map())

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

test("keys that somebody leaves without a word are late, whoever has the lock after that", () => {
  const isLate = complains(LATE, (news, note) => {
    news.add(note(PROGRAM, Called.SLEEPS, 0))
    news.comes(keysBy(PAGE))
    news.unlocks(PAGE)
    news.add(note(OTHER, Happened.HELD, 0, LATE))
  })
  expect(isLate).toBe(true)
})
