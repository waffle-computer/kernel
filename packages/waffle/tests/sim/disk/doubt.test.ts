import { expect, test } from "bun:test"
import { answered, type Called } from "./doubt.ts"
import { History } from "./history.ts"
import { AfterFailure, Medium, NOTHING_SURVIVES } from "./medium.ts"
import { Model, OpKind } from "./model.ts"
import { op } from "./scenario.ts"

const BLOCK = 4096
const NS_PER_MS = 1_000_000n
const plain = (): number => 0
/** When `/a` was saved, when it was written over, and when `/b` came. */
const [SAVED, WRITTEN, LATER] = [10, 20, 30] as const
/** Where the first page of the second `/a` is, and the other one. */
const [LOST, KEPT] = [5, 6] as const

/** Contents that no other write has. */
const contents = (stamp: number, pages = 1): Uint8Array =>
  new Uint8Array(Int32Array.from({ length: (pages * BLOCK) / 4 }, (_, i) => stamp ^ i).buffer)

interface Life {
  readonly medium: Medium
  readonly past: History<Model>
  readonly called: Called
}
function write({ past }: Life, path: string, bytes: Uint8Array, ms: number): void {
  const model = past.stateAt(past.latest).copy()
  if (!model.has(path)) model.created(path)
  model.wrote(path, bytes, 0)
  const changed = BigInt(ms) * NS_PER_MS
  model.learn(path, { number: path.charCodeAt(1), changed, modified: changed, contents: changed })
  past.add(model.picture(), model)
}
/** An `fsync` covers the first `/a`. The flush of the second one fails, and the system forgets its first page. */
function afterFailedFlush(): Life {
  const first = new Model()
  const life: Life = {
    medium: new Medium(),
    past: new History(first.picture(), first),
    called: new Map(),
  }
  const { medium, past } = life
  write(life, "/a", contents(1 << 16, 2), SAVED)
  past.confirm(past.latest, { flush: 1, group: 1 })
  const second = contents(2 << 16, 2)
  write(life, "/a", second, WRITTEN)
  medium.resize(8 * BLOCK)
  medium.write(second.subarray(BLOCK), KEPT * BLOCK)
  medium.flush()
  medium.write(second.subarray(0, BLOCK), LOST * BLOCK)
  medium.failFlush(NOTHING_SURVIVES, AfterFailure.FORGOTTEN, plain)
  return life
}
const answer = (life: Life, told?: number, found = life.past.latest): number[] =>
  answered({ ...life, found, version: life.past.latest, told }).flatMap(({ block, isKnown }) =>
    isKnown ? [block] : [],
  )
const lacks = ({ past, medium }: Life, path: string, page: number): boolean =>
  past.stateAt(past.latest).pictureWithout(new Map([[path, [page]]]), medium) !== undefined

test("a block may be missing after a power cut when the page has heard of it before the answer", () => {
  const life = afterFailedFlush()
  expect(answer(life, WRITTEN)).toEqual([LOST])
  // As long as the system has it, a mount has to show it.
  expect(lacks(life, "/a", 0)).toBe(false)
  life.medium.cutPower(NOTHING_SURVIVES, plain)
  expect(lacks(life, "/a", 0)).toBe(true)
  expect(lacks(life, "/a", 1)).toBe(false)
})

test("without a word before the answer nothing may be missing, whatever the page hears later", () => {
  const life = afterFailedFlush()
  expect(answer(life)).toEqual([])
  expect(answer(life, WRITTEN)).toEqual([])
  life.medium.cutPower(NOTHING_SURVIVES, plain)
  expect(lacks(life, "/a", 0)).toBe(false)
})

test("what the page has heard of an older commit says nothing of this one", () => {
  const life = afterFailedFlush()
  expect(answer(life, SAVED - 1)).toEqual([])
  life.medium.cutPower(NOTHING_SURVIVES, plain)
  expect(lacks(life, "/a", 0)).toBe(false)
})

test("a page can only hear of what the mount has found, not of what it has written itself", () => {
  const life = afterFailedFlush()
  expect(answer(life, WRITTEN, life.past.latest - 1)).toEqual([])
  life.medium.cutPower(NOTHING_SURVIVES, plain)
  expect(lacks(life, "/a", 0)).toBe(false)
})

test("a block that is written again before the answer has to be there", () => {
  const life = afterFailedFlush()
  life.medium.write(contents(2 << 16, 2).subarray(0, BLOCK), LOST * BLOCK)
  life.medium.flush()
  expect(answer(life, WRITTEN)).toEqual([])
})

test("only the page that had the block may be missing, until somebody writes over it", () => {
  const life = afterFailedFlush()
  expect(answer(life, WRITTEN)).toEqual([LOST])
  write(life, "/b", contents(3 << 16), LATER)
  const kept = life.past.stateAt(life.past.latest)
  life.medium.cutPower(NOTHING_SURVIVES, plain)
  expect(lacks(life, "/a", 0)).toBe(true)
  expect(lacks(life, "/b", 0)).toBe(false)
  expect(kept.lacksSome(life.medium)).toBe(true)
  write(life, "/a", contents(4 << 16), LATER + 1)
  expect(lacks(life, "/a", 0)).toBe(false)
  expect(life.past.stateAt(life.past.latest).lacksSome(life.medium)).toBe(false)
})

test("programs leave a file alone that has lost a page, but for deleting or emptying it", () => {
  const life = afterFailedFlush()
  answer(life, WRITTEN)
  life.medium.cutPower(NOTHING_SURVIVES, plain)
  const state = life.past.stateAt(life.past.latest)
  const allows = (kind: OpKind, length = BLOCK): boolean =>
    state.allows(op(kind, { path: "/a", length }))
  const asks = [OpKind.READ, OpKind.WRITE, OpKind.TRUNCATE, OpKind.UNLINK]
  expect(asks.map((kind) => allows(kind))).toEqual([true, true, true, true])
  state.giveUp(life.medium)
  expect(asks.map((kind) => allows(kind))).toEqual([false, false, false, true])
  expect(allows(OpKind.TRUNCATE, 0)).toBe(true)
  state.resized("/a", 0)
  expect(allows(OpKind.WRITE)).toBe(true)
})
