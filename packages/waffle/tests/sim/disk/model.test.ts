import { expect, test } from "bun:test"
import { KEPT, Model, TOP } from "./model.ts"
import { NS_PER_MS } from "./times.ts"
import type { Facts } from "./volume-program.ts"

/** What the clock says, in ms. */
const NOW = 1_000_000
const CLOCK = BigInt(NOW) * NS_PER_MS
const EARLIER = CLOCK - 5n * NS_PER_MS
/** The latest change was made before the clock was put back by a day. */
const LATER = CLOCK + 86_400_000n * NS_PER_MS
/** How far the clock is behind when changes only keep their order. */
const A_LITTLE = 1_000n * NS_PER_MS

const PATH = "/a"
const facts = (changed: bigint, modified = changed): Facts => ({
  number: 1,
  changed,
  modified,
  contents: changed,
  accessed: EARLIER,
})
/** What is wrong when a file with the times `old` has the times `now` after this change. */
function after(change: (model: Model) => void, old: Facts, now: Facts): string | undefined {
  const model = new Model()
  model.created(PATH)
  model.learn(PATH, old)
  const next = model.copy(NOW)
  change(next)
  return next.learn(PATH, now)
}
const empties = (model: Model): void => model.resized(PATH, 0)
const emptied = (old: Facts, now: Facts) => after(empties, old, now)
const NEW_CONTENTS = `${PATH} has new contents`
const OLD_CONTENTS = `${PATH} has the contents that it had`
const TOO_EARLY = `${PATH} changed at`

test("a file that is emptied twice in one millisecond has the clock's own time twice after the clock was put back", () => {
  expect(emptied(facts(LATER, CLOCK), facts(LATER + 1n, CLOCK))).toBeUndefined()
})

test("with a clock that nobody has put back its modified time is new", () => {
  expect(emptied(facts(CLOCK), facts(CLOCK + 1n))).toBeUndefined()
  expect(emptied(facts(CLOCK), facts(CLOCK + 1n, CLOCK))).toStartWith(NEW_CONTENTS)
  const ahead = CLOCK + A_LITTLE
  expect(emptied(facts(ahead), facts(ahead + 1n))).toBeUndefined()
  expect(emptied(facts(ahead), facts(ahead + 1n, CLOCK))).toStartWith(NEW_CONTENTS)
})

test("after the clock was put back the modified time is what the clock says, and nothing else", () => {
  for (const old of [EARLIER, LATER]) {
    expect(emptied(facts(LATER, old), facts(LATER + 1n, CLOCK))).toBeUndefined()
    expect(emptied(facts(LATER, old), facts(LATER + 1n, old))).toStartWith(NEW_CONTENTS)
  }
  expect(emptied(facts(LATER), facts(LATER + 1n))).toStartWith(NEW_CONTENTS)
})

test("a change comes after all others, not before the clock, and not long after both", () => {
  expect(emptied(facts(EARLIER), facts(CLOCK))).toBeUndefined()
  expect(emptied(facts(EARLIER), facts(EARLIER + 1n))).toStartWith(TOO_EARLY)
  expect(emptied(facts(EARLIER), facts(CLOCK + 2n))).toBeUndefined()
  expect(emptied(facts(EARLIER), facts(CLOCK + 1_000n))).toStartWith(TOO_EARLY)
  expect(emptied(facts(LATER, CLOCK), facts(LATER, CLOCK))).toStartWith(TOO_EARLY)
  expect(emptied(facts(LATER, CLOCK), facts(CLOCK))).toStartWith(TOO_EARLY)
})

test("the version of the contents is new, and nobody has read the file", () => {
  const now = facts(CLOCK)
  expect(emptied(facts(EARLIER), { ...now, contents: EARLIER })).toStartWith(NEW_CONTENTS)
  expect(emptied(facts(EARLIER), { ...now, accessed: CLOCK })).toStartWith(NEW_CONTENTS)
})

test("another mode renews only the time of the change", () => {
  const chmods = (model: Model): void => model.changedMode(PATH, 0o600)
  const old = facts(EARLIER)
  const now = { ...old, changed: CLOCK }
  expect(after(chmods, old, now)).toBeUndefined()
  expect(after(chmods, old, old)).toStartWith(TOO_EARLY)
  expect(after(chmods, old, { ...now, modified: CLOCK })).toStartWith(OLD_CONTENTS)
  expect(after(chmods, old, { ...now, contents: CLOCK })).toStartWith(OLD_CONTENTS)
})

test("a file that nobody has changed keeps all of its times", () => {
  const old = facts(EARLIER)
  const nothing = (): void => {}
  expect(after(nothing, old, old)).toBeUndefined()
  for (const time of ["changed", "modified", "contents", "accessed"] as const)
    expect(after(nothing, old, { ...old, [time]: CLOCK })).toStartWith(`${PATH} has not changed`)
})

test("a call has changed a file that only loses one of its names, and the last one leaves only the directory", () => {
  const model = new Model()
  for (const path of [PATH, "/b"]) model.created(path)
  model.linked(PATH, "/c")
  const touchedBy = (change: (next: Model) => void): readonly string[] => {
    const next = model.copy(NOW)
    change(next)
    return next.touchedPaths().toSorted()
  }
  expect(touchedBy((next) => next.renamed("/b", "/c"))).toEqual([TOP, PATH, "/c"])
  expect(touchedBy((next) => next.removed("/c"))).toEqual([TOP, PATH])
  expect(touchedBy((next) => next.removed("/b"))).toEqual([TOP])
  expect(touchedBy(() => {})).toEqual([])
})

test("the top directory was there before anybody asked, and has new times with each new name", () => {
  const top = (changed: bigint): Facts => ({ ...facts(changed), number: 2, contents: 0n })
  const model = new Model().copy(NOW)
  model.created(PATH)
  expect(model.learn(TOP, top(CLOCK))).toBeUndefined()
  const next = model.copy(NOW + 1)
  next.created("/b")
  expect(next.learn(TOP, top(CLOCK))).toStartWith("/ changed at")
  const right = model.copy(NOW + 1)
  right.created("/b")
  expect(right.learn(TOP, top(CLOCK + NS_PER_MS))).toBeUndefined()
})

test("a mount shows the times of the last change", () => {
  const model = new Model()
  model.created(PATH)
  const old = facts(EARLIER)
  model.learn(PATH, old)
  const shows = (now: Facts) => model.misses(new Map([[PATH, now]]))
  expect(shows(old)).toBeUndefined()
  for (const time of ["changed", "modified", "contents", "accessed"] as const)
    expect(shows({ ...old, [time]: CLOCK })).toContain("after a mount")
})

test("the end of an open file without a name takes a time that only the next change shows", () => {
  const closing = (loses: (model: Model) => void): Model => {
    const model = new Model()
    model.created(PATH)
    model.created("/b")
    model.learn("/b", { ...facts(EARLIER), number: 2 })
    model.keptOpen(PATH)
    loses(model)
    model.closesKept(NOW + 1)
    return model
  }
  const emptiesOther = (model: Model, changed: bigint): string | undefined => {
    const next = model.copy(NOW)
    next.resized("/b", 0)
    return next.learn("/b", { ...facts(changed), number: 2, accessed: EARLIER })
  }
  const closed = closing((model) => {
    model.removed(PATH)
    model.learn(TOP, { ...facts(EARLIER + 1n), number: 3, contents: 0n })
  }).copy(NOW)
  expect(emptiesOther(closed, CLOCK + NS_PER_MS)).toBeUndefined()
  expect(emptiesOther(closed, CLOCK + NS_PER_MS + 1_000n)).toContain(" changed at")
  expect(emptiesOther(closed, EARLIER)).toContain(" changed at")
  // With a name it goes on.
  expect(
    emptiesOther(
      closing(() => {}),
      CLOCK + NS_PER_MS,
    ),
  ).toContain(" changed at")
  closed.resized("/b", 0)
  closed.learn("/b", { ...facts(CLOCK), number: 2 })
  expect(emptiesOther(closed, CLOCK + 2n * NS_PER_MS)).toContain(" changed at")
})

test("a mount doesn't know the time of a file without a name that was closed before it was saved", () => {
  const WRITTEN = CLOCK - NS_PER_MS
  const other = (changed: bigint): Facts => ({ ...facts(changed), number: 2, accessed: EARLIER })
  const writesUnnamed = (): Model => {
    const model = new Model()
    for (const path of [PATH, "/b"]) model.created(path)
    model.learn("/b", other(EARLIER))
    model.keptOpen(PATH)
    model.removed(PATH)
    model.wrote(KEPT, new Uint8Array(1), 0)
    model.learn(KEPT, facts(WRITTEN))
    return model
  }
  const changesOther = (model: Model, isMounted: boolean, changed: bigint): string | undefined => {
    const next = model.copy(NOW - 3, isMounted)
    next.changedMode("/b", 0o600)
    return next.learn("/b", { ...other(EARLIER), changed })
  }
  const between = CLOCK - 3n * NS_PER_MS
  const lost = writesUnnamed()
  expect(changesOther(lost, true, between)).toBeUndefined()
  // The tab that has closed it still knows.
  expect(changesOther(lost, false, between)).toContain(" changed at")
  expect(changesOther(lost, true, EARLIER)).toContain(" changed at")
  const saved = writesUnnamed()
  saved.savedOpen(saved)
  expect(changesOther(saved, true, between)).toContain(" changed at")
  expect(changesOther(saved, true, WRITTEN + 1n)).toBeUndefined()
  // It may be an earlier state that the disk has.
  saved.mayBe(lost)
  expect(changesOther(saved, true, between)).toBeUndefined()
})
