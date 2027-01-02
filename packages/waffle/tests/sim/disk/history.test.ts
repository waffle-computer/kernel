import { expect, test } from "bun:test"
import { History } from "./history.ts"
import { Model } from "./model.ts"
import { spansOf } from "./states.ts"

const NS_PER_MS = 1_000_000n
/** When a mount looks, in ms. */
const NOW = 90
const EMPTY = new Model().picture()

const at = (ms: number, number: number) => {
  const time = BigInt(ms) * NS_PER_MS
  return { number, changed: time, modified: time, contents: time, accessed: time }
}
type Change = (model: Model) => void
/** A new file, whose time the volume says. */
const makes =
  (path: string, ms: number, number: number): Change =>
  (model) => {
    model.created(path)
    model.learn(path, at(ms, number))
  }
/** It can't say the time of a file that is gone. */
const removes =
  (path: string): Change =>
  (model) =>
    model.removed(path)

function pastOf(...changes: readonly Change[]): History<Model> {
  const past = new History(EMPTY, new Model())
  for (const change of changes) {
    const model = past.stateAt(past.latest).copy(NOW)
    change(model)
    past.add(model.picture(), model)
  }
  return past
}

test("a state changed when the volume says so, and otherwise at any time until the next change it tells of", () => {
  const past = pastOf(
    makes("/a", 10, 1),
    makes("/b", 20, 2),
    removes("/b"),
    makes("/c", 40, 3),
    removes("/c"),
  )
  expect(spansOf(past, [1, 2, 3, 4, 5], NOW)).toEqual([
    { from: 10, to: 10 },
    { from: 20, to: 20 },
    { from: 20, to: 40 },
    { from: 40, to: 40 },
    { from: 40, to: NOW },
  ])
})

test("only states from the last `fsync` on can be what a mount shows", () => {
  const past = pastOf(makes("/a", 10, 1), removes("/a"), makes("/b", 30, 2), removes("/b"))
  const looksEmpty = (): readonly number[] =>
    past.fitting(
      EMPTY,
      () => undefined,
      ({ picture }) => picture,
    )
  expect(looksEmpty()).toEqual([0, 2, 4])
  past.confirm(1, { flush: 1, group: 1 })
  expect(looksEmpty()).toEqual([2, 4])
  past.confirm(3, { flush: 2, group: 2 })
  expect(looksEmpty()).toEqual([4])
})

test("a commit has nothing from before the `fsync` that was answered with the commit before", () => {
  const past = pastOf(
    makes("/a", 10, 1),
    makes("/b", 20, 2),
    makes("/c", 30, 3),
    makes("/d", 40, 4),
  )
  // Nobody knows here where the commit begins.
  expect(past.statesBefore(2, 4)).toEqual([0, 1, 2, 3])
  const early = pastOf(makes("/a", 10, 1), makes("/b", 20, 2))
  // The second file came while the `fsync` for the first one was still on its way.
  early.confirm(1, { flush: 1, group: 1 })
  early.add("later", early.stateAt(2))
  early.add("last", early.stateAt(2))
  expect(early.statesBefore(2, 4)).toEqual([1, 2])
  // There was one more commit in between.
  expect(early.statesBefore(3, 4)).toEqual([1, 2, 3])
  early.goBackTo(1, [])
  expect(early.statesBefore(2, 1)).toEqual([1])
  // The second file is gone. What comes now came after that `fsync`.
  early.add("new", early.stateAt(1))
  early.add("newest", early.stateAt(1))
  expect(early.statesBefore(2, 3)).toEqual([1])
})

test("a state keeps the time that a mount has found, also when later mounts go on from other states", () => {
  const past = pastOf(makes("/a", 10, 1), makes("/b", 20, 2), makes("/c", 30, 3))
  const [first, second] = [[{ from: 10, to: 10 }], [{ from: 30, to: 30 }]]
  past.goBackTo(1, first)
  past.add("next", past.stateAt(1))
  past.goBackTo(2, second)
  expect([past.timesOf(1), past.fork().timesOf(1), past.timesOf(2)]).toEqual([first, first, second])
  past.goBackTo(1, second)
  expect([past.timesOf(1), past.timesOf(2)]).toEqual([second, undefined])
})

test("a state with other facts than a mount shows is none that it can be", () => {
  const past = pastOf(makes("/a", 10, 1), removes("/a"), makes("/a", 30, 2))
  const facts = new Map([["/a", at(30, 2)]])
  const fits = past.fitting(
    past.pictureAt(3),
    (state) => state.misses(facts),
    ({ picture }) => picture,
  )
  expect(fits).toEqual([3])
})
