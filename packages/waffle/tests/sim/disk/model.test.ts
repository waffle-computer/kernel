import { expect, test } from "bun:test"
import { Model } from "./model.ts"
import { NS_PER_MS } from "./states.ts"
import type { Facts } from "./volume-program.ts"

/** What the clock says, in ms. */
const NOW = 1_000_000
const CLOCK = BigInt(NOW) * NS_PER_MS
/** The latest change was made before the clock was put back by a day. */
const LATER = CLOCK + 86_400_000n * NS_PER_MS
/** How far the clock is behind when changes only keep their order. */
const A_LITTLE = 1_000n * NS_PER_MS

const PATH = "/a"
const facts = (changed: bigint, modified: bigint): Facts => ({
  number: 1,
  changed,
  modified,
  contents: changed,
})
/** What is wrong when an empty file with the times `old` is emptied and then has the times `now`. */
function emptied(old: Facts, now: Facts): string | undefined {
  const model = new Model()
  model.created(PATH)
  expect(model.learn(PATH, old, NOW)).toBeUndefined()
  model.renewed(PATH)
  return model.learn(PATH, now, NOW)
}

test("a file that is emptied twice in one millisecond has the clock's own time twice after the clock was put back", () => {
  expect(emptied(facts(LATER, CLOCK), facts(LATER + 1n, CLOCK))).toBeUndefined()
})

test("with a clock that nobody has put back its modified time is new", () => {
  expect(emptied(facts(CLOCK, CLOCK), facts(CLOCK + 1n, CLOCK + 1n))).toBeUndefined()
  expect(emptied(facts(CLOCK, CLOCK), facts(CLOCK + 1n, CLOCK))).toContain("was emptied")
  const ahead = CLOCK + A_LITTLE
  expect(emptied(facts(ahead, CLOCK), facts(ahead + 1n, CLOCK))).toContain("was emptied")
})

test("after the clock was put back an old modified time that is not the clock's is one that was forgotten", () => {
  const before = CLOCK - NS_PER_MS
  expect(emptied(facts(LATER, before), facts(LATER + 1n, CLOCK))).toBeUndefined()
  expect(emptied(facts(LATER, before), facts(LATER + 1n, before))).toContain("was emptied")
  expect(emptied(facts(LATER, LATER), facts(LATER + 1n, LATER))).toContain("was emptied")
})

test("the time of the change is always new, and what is wrong names the old times and the new ones", () => {
  const now = facts(LATER, CLOCK)
  const times = `${LATER} ${CLOCK} ${LATER}`
  expect(emptied(now, now)).toBe(
    `${PATH} was emptied at ${CLOCK}, and had the times ${times}, and now ${times}`,
  )
})
