import { expect, test } from "bun:test"
import { IS_RETIRED, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { PropertyLedger } from "../engine.ts"
import { FROM_STOPPED } from "./properties.ts"
import { TO_WAITER } from "./turns/properties.ts"
import { check } from "./turns/rules.ts"
import { Seen } from "./watch.ts"

const [WRITER, WAITER, PAGE] = [0, 1, 2] as const
const owner = WRITER + 1
const waiting = owner | LOCK_WAITERS
const plan = {
  isChecked: false,
  writers: 1,
  waiters: 1,
  steps: 1,
  times: 1,
  rests: 0,
  inside: 0,
  calls: [],
  rounds: 1,
  end: { who: WRITER, isTold: true, afterMs: 0 },
}
const note = (actor: number, kind: Seen, a: number, b: number) => ({
  actor,
  kind,
  a,
  b,
  d: 0,
  at: 0,
  step: 0,
})
test("clearing a retired writer's lock does not hand it to a waiter", () => {
  const taken = [
    note(PAGE, Seen.MARK, owner, IS_RETIRED),
    note(WRITER, Seen.LOCK, 0, owner),
    note(WAITER, Seen.LOCK, owner, waiting),
  ]
  const next = (WAITER + 1) | LOCK_WAITERS
  const dropped = note(WAITER, Seen.LOCK, next, 0)
  const coverage = (...changes: typeof taken) => {
    const rules = new PropertyLedger()
    check(rules, plan, taken.concat(changes, dropped), [0, 0])
    expect(rules.violation).toBeUndefined()
    expect(rules.coverage().sometimes[FROM_STOPPED]).toBe(1)
    return rules.coverage().sometimes[TO_WAITER]
  }
  const cleared = note(PAGE, Seen.LOCK, waiting, 0)
  expect(coverage(cleared, note(WAITER, Seen.LOCK, 0, next))).toBeUndefined()
  expect(coverage(note(WAITER, Seen.LOCK, waiting, next))).toBe(1)
})
