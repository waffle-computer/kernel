/** Lists in which each plan has to come to its own moments, and that may not be empty. */
import { expect, test } from "bun:test"
import { allReach, everyTurnOf, everyTwoTurnsOf } from "../parts/every-turn.ts"
import { Role } from "../parts/fork-signals/plan.ts"
import { ForkMoment } from "../parts/fork-signals/rules.ts"
import { PLANS } from "../parts/fork-signals/suite.ts"
import { HANG_MS } from "../seed-tests.ts"
import { forkSignalsInRust } from "./suites.ts"

test(
  "a plan that misses a moment is named, although another one of its list comes to it",
  async () => {
    const together = PLANS.find(({ isApart }) => !isApart)!
    const apart = PLANS.find(({ isApart }) => isApart)!
    const search = everyTurnOf(forkSignalsInRust, {
      turns: allReach([together, apart], ForkMoment.DURING),
      first: Role.FORKER,
      other: Role.SENDER,
    })
    const { failure, isWhole, missing } = await search.tryAll()
    expect(failure).toBeUndefined()
    expect(isWhole).toBe(true)
    expect(missing).toEqual([`${ForkMoment.DURING} in part 2`])
  },
  HANG_MS,
)

test("a list without a plan is refused, because it would pass without a run", () => {
  const actors = { first: Role.FORKER, other: Role.SENDER }
  expect(() => allReach([], ForkMoment.DURING)).toThrow("nothing to try")
  expect(() => everyTurnOf(forkSignalsInRust, { turns: [], ...actors })).toThrow("nothing to try")
  expect(() => everyTwoTurnsOf(forkSignalsInRust, { turns: [], ...actors })).toThrow(
    "nothing to try",
  )
})
