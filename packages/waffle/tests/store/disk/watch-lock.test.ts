/** One question tells a page whether a Worker lives, and later when it doesn't any more. */
import { beforeEach, expect, test } from "bun:test"
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"
import { type GiveBack, holdLock, type Locks, watchLock } from "../../../store/disk/web-locks.ts"

const NAME = "the Worker's"
const PAGE = "page"
/** Longer than any answer takes here. */
const settled = (): Promise<void> => Bun.sleep(5)

let locks: FakeLocks
let page: Locks
beforeEach(() => {
  locks = new FakeLocks()
  page = locks.manager(PAGE)
})
const hold = (): Promise<GiveBack> => holdLock(locks.manager("worker"), NAME)
const questions = (): number => locks.requested.filter((name) => name === NAME).length
/** What has settled so far. */
function endOf(released: Promise<void>): () => boolean {
  let isOver = false
  void released.then(() => (isOver = true))
  return () => isOver
}

test("a lock that somebody has is watched until it is free, without a second question", async () => {
  const giveBack = await hold()
  const taken = await watchLock(page, NAME)
  const isOver = endOf(taken!.released)
  await settled()
  expect(isOver()).toBe(false)
  await giveBack()
  await taken!.released
  // The first is the holder's own.
  expect(questions()).toBe(2)
})
test("a free lock is told as free, and nothing is left behind", async () => {
  expect(await watchLock(page, NAME)).toBeUndefined()
  await settled()
  expect(locks.heldNames()).toEqual([])
  expect(locks.entries(PAGE)).toBe(0)
})
test("a browser that refuses the question proves nothing, so it is asked again", async () => {
  const giveBack = await hold()
  let refusals = 1
  locks.refuse = (name) => name === NAME && refusals-- > 0
  const taken = await watchLock(page, NAME)
  const isOver = endOf(taken!.released)
  await settled()
  expect(isOver()).toBe(false)
  await giveBack()
  await taken!.released
})
test.each([
  ["before it has an answer", 0],
  ["while it waits for the end", 5],
])("a page that WebKit suspends %s still hears of the end, and not before", async (_what, ms) => {
  const giveBack = await hold()
  const watching = watchLock(page, NAME)
  await Bun.sleep(ms)
  locks.suspend(PAGE)()
  const isOver = endOf((await watching)!.released)
  await settled()
  expect(isOver()).toBe(false)
  await giveBack()
  await (await watching)!.released
})
