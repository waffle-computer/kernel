import { expect, test } from "bun:test"
import { AfterFailure, Medium, NOTHING_SURVIVES } from "./medium.ts"
import { BLOCK } from "./whole-roots.ts"
import { Model, OpKind } from "./model.ts"
import { op } from "./scenario.ts"

const plain = (): number => 0
/** Since when changes may be missing. */
const SINCE = 20
/** What the mount showed that has said so. */
const SHOWN = "/a, /b"
/** Where the two pages of `/a` are, the first of which is lost, and the page of `/b`. */
const [LOST, KEPT, TWIN] = [5, 6, 7] as const

/** Contents that no other stamp gives. */
const contents = (stamp: number, pages = 1): Uint8Array =>
  new Uint8Array(Int32Array.from({ length: (pages * BLOCK) / 4 }, (_, i) => stamp ^ i).buffer)
const [FIRST, OTHER] = [contents(1 << 16), contents(2 << 16)] as const

interface Life {
  readonly medium: Medium
  readonly state: Model
}
/** `/b` has the same bytes as the first page of `/a`. The flush of that one fails, and the system forgets it. A mount shows both. */
function afterFailedFlush(): Life {
  const [medium, state] = [new Medium(), new Model()]
  state.created("/a")
  state.wrote("/a", FIRST, 0)
  state.wrote("/a", OTHER, BLOCK)
  state.created("/b")
  state.wrote("/b", FIRST, 0)
  medium.resize(8 * BLOCK)
  medium.write(OTHER, KEPT * BLOCK)
  medium.write(FIRST, TWIN * BLOCK)
  medium.flush()
  medium.write(FIRST, LOST * BLOCK)
  medium.failFlush(NOTHING_SURVIVES, AfterFailure.FORGOTTEN, plain)
  state.foundIn([
    { path: "/a", page: 0, block: LOST },
    { path: "/a", page: 1, block: KEPT },
    { path: "/b", page: 0, block: TWIN },
  ])
  return { medium, state }
}
const cutPower = ({ medium }: Life): void => medium.cutPower(NOTHING_SURVIVES, plain)
const mayLack = ({ state, medium }: Life, path: string, page: number): boolean =>
  state.pictureWithout(new Map([[path, [page]]]), medium) !== undefined

test("a lost block may be missing after a power cut when the page has heard of it", () => {
  const life = afterFailedFlush()
  expect(life.medium.lost.map(({ block }) => block)).toEqual([LOST])
  life.medium.tell(LOST, SINCE, SHOWN)
  expect(life.state.doubts(life.medium)).toMatchObject([{ told: SINCE, isGone: false }])
  // As long as the system has it, a mount has to show it.
  expect(mayLack(life, "/a", 0)).toBe(false)
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(true)
  expect(life.state.doubts(life.medium)).toMatchObject([{ told: SINCE, isGone: true }])
  // One in the same file, and one with the same bytes.
  expect(mayLack(life, "/a", 1)).toBe(false)
  expect(mayLack(life, "/b", 0)).toBe(false)
})

test("without a word to the page nothing may be missing", () => {
  const life = afterFailedFlush()
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(false)
  expect(life.medium.lost).toEqual([])
})

test("contents that never got to the disk may be missing only once the page has heard of it", () => {
  const life = afterFailedFlush()
  const { medium, state } = life
  cutPower(life)
  medium.miss(LOST, state.withoutPage("/a", 0))
  expect(mayLack(life, "/a", 0)).toBe(false)
  const untold = { state, medium: medium.copy() }
  cutPower(untold)
  expect(untold.medium.missing).toEqual([])
  medium.tell(LOST, SINCE, SHOWN)
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(true)
  // Whoever writes it after that has it on the disk, and nothing may be missing.
  medium.write(FIRST, LOST * BLOCK)
  medium.flush()
  expect(mayLack(life, "/a", 0)).toBe(false)
})

test("a mount that goes by the commit again has to tell of the block anew, but not one after the next power cut", () => {
  const life = afterFailedFlush()
  const { medium, state } = life
  medium.tell(LOST, SINCE, SHOWN)
  cutPower(life)
  medium.miss(LOST, contents(0))
  medium.miss(LOST, state.withoutPage("/a", 0))
  expect(medium.missing.map(({ block }) => block)).toEqual([LOST])
  expect(mayLack(life, "/a", 0)).toBe(false)
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(true)
  expect(medium.doubtOf(LOST)).toMatchObject({ told: SINCE, shown: SHOWN })
})

test("a block that is written again counts as saved once a flush has returned, whatever the page has heard", () => {
  const life = afterFailedFlush()
  const { medium, state } = life
  medium.tell(LOST, SINCE, SHOWN)
  medium.write(FIRST, LOST * BLOCK)
  expect(state.doubts(medium)).toHaveLength(1)
  const unsaved = { state, medium: medium.copy() }
  cutPower(unsaved)
  expect(mayLack(unsaved, "/a", 0)).toBe(true)
  medium.flush()
  expect(state.doubts(medium)).toEqual([])
  medium.write(OTHER, LOST * BLOCK)
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(false)
})

test("where flushes can be lost, one alone does not make a block saved again", () => {
  const { medium } = afterFailedFlush()
  const loose = new Medium(1)
  loose.write(FIRST, LOST * BLOCK)
  loose.failFlush(NOTHING_SURVIVES, AfterFailure.FORGOTTEN, plain)
  for (const disk of [medium, loose]) {
    disk.write(FIRST, LOST * BLOCK)
    disk.flush()
  }
  expect([medium, loose].map(({ lost }) => lost.length)).toEqual([0, 1])
  loose.flush()
  expect(loose.lost).toEqual([])
})

test("a block that is lost by writing something else over it has no excuse", () => {
  const life = afterFailedFlush()
  life.medium.tell(LOST, SINCE, SHOWN)
  life.medium.write(OTHER, LOST * BLOCK)
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(false)
})

test("a block that another file has by then is something else, also with the same bytes", () => {
  const { medium, state } = afterFailedFlush()
  const place = (path: string) => [{ path, page: 0, block: LOST }]
  medium.tell(LOST, SINCE, SHOWN)
  // The next mount finds it where it was.
  medium.renew(state.foundIn(place("/a")))
  expect(medium.doubtOf(LOST)).toMatchObject({ told: SINCE })
  state.removed("/a")
  state.created("/c")
  state.wrote("/c", FIRST, 0)
  medium.renew(state.foundIn(place("/c")))
  expect(medium.doubtOf(LOST)).toBeUndefined()
  expect(medium.lost.map(({ block }) => block)).toEqual([LOST])
  // The power has taken it, and then somebody has saved it.
  medium.tell(LOST, SINCE, SHOWN)
  medium.cutPower(NOTHING_SURVIVES, plain)
  medium.write(FIRST, LOST * BLOCK)
  medium.flush()
  expect(medium.lost).toEqual([])
})

test("a page that a program writes is somewhere else from then on", () => {
  const life = afterFailedFlush()
  const { medium, state } = life
  medium.tell(LOST, SINCE, SHOWN)
  cutPower(life)
  expect(mayLack(life, "/a", 0)).toBe(true)
  state.wrote("/a", FIRST, 0)
  expect(mayLack(life, "/a", 0)).toBe(false)
  expect(state.doubts(medium)).toEqual([])
})

test("programs leave a file alone that has lost a page, but for deleting or emptying it", () => {
  const life = afterFailedFlush()
  const { medium, state } = life
  const allows = (kind: OpKind, length = BLOCK): boolean =>
    state.allows(op(kind, { path: "/a", length }))
  const asks = [OpKind.READ, OpKind.WRITE, OpKind.TRUNCATE, OpKind.UNLINK]
  medium.tell(LOST, SINCE, SHOWN)
  state.giveUp(medium)
  expect(asks.map((kind) => allows(kind))).toEqual([true, true, true, true])
  cutPower(life)
  state.giveUp(medium)
  expect(asks.map((kind) => allows(kind))).toEqual([false, false, false, true])
  expect(allows(OpKind.TRUNCATE, 0)).toBe(true)
  state.resized("/a", 0)
  expect(allows(OpKind.WRITE)).toBe(true)
})
