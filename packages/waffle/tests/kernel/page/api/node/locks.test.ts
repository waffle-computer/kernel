/** The locks of a host do what the kernel wants of a browser's. */
import { expect, test } from "bun:test"
import { type Ask, LockTable, locksFrom } from "../../../../../kernel/node/locks.ts"
import { type FromThread, Proxy, type ToThread } from "../../../../../kernel/node/messages.ts"
import {
  holdLock,
  isTaken,
  KeptLock,
  watchLock,
  whenReleased,
} from "../../../../../store/disk/web-locks.ts"

const NAME = "one"
/** Longer than any answer takes here. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))
const locks = () => locksFrom(new LockTable().ask)

test("one after the other has a lock, in the order in which they asked", async () => {
  const all = locks()
  const order: string[] = []
  const first = await holdLock(all, NAME)
  const wait = (who: string) => all.request(NAME, {}, () => void order.push(who))
  const both = [wait("second"), wait("third")]
  await settled()
  expect(order).toEqual([])
  await first()
  await Promise.all(both)
  expect(order).toEqual(["second", "third"])
})
test("those who share it have it together, but don't pass one who waits to have it alone", async () => {
  const all = locks()
  const order: string[] = []
  const share = (who: string, until?: Promise<void>) =>
    all.request(NAME, { mode: "shared" }, () => (order.push(who), until))
  const end = Promise.withResolvers<void>()
  const two = [share("a", end.promise), share("b", end.promise)]
  const alone = all.request(NAME, {}, () => void order.push("alone"))
  const late = share("late")
  await settled()
  expect(order).toEqual(["a", "b"])
  end.resolve()
  await Promise.all(two.concat(alone, late))
  expect(order).toEqual(["a", "b", "alone", "late"])
})
test("who only looks gets an answer at once, and leaves nothing behind", async () => {
  const all = locks()
  expect(await isTaken(all, NAME)).toBe(false)
  const giveBack = await holdLock(all, NAME)
  expect(await isTaken(all, NAME)).toBe(true)
  await giveBack()
  expect(await isTaken(all, NAME)).toBe(false)
  await (
    await holdLock(all, NAME)
  )()
})
test("one question tells whether somebody has a lock, and when nobody has it any more", async () => {
  const all = locks()
  expect(await watchLock(all, NAME)).toBeUndefined()
  const giveBack = await holdLock(all, NAME)
  const taken = await watchLock(all, NAME)
  await giveBack()
  await taken!.released
  expect(await isTaken(all, NAME)).toBe(false)
})
test("who gives up waiting is told so, and the next one gets the lock", async () => {
  const all = locks()
  const giveBack = await holdLock(all, NAME)
  const over = new AbortController()
  const gone = whenReleased(all, NAME, over.signal)
  const next = whenReleased(all, NAME)
  over.abort()
  await expect(gone).rejects.toThrow("abort")
  await giveBack()
  await next
  expect(await isTaken(all, NAME)).toBe(false)
})
test("a lock is free again when the work that had it fails", async () => {
  const all = locks()
  const work = all.request(NAME, {}, () => Promise.reject(new Error("no")))
  await expect(work).rejects.toThrow("no")
  expect(await isTaken(all, NAME)).toBe(false)
})
test("the lock that a page keeps is taken for others until it lets go", async () => {
  const all = locks()
  const kept = new KeptLock(all, NAME)
  await kept.held
  expect(await isTaken(all, NAME)).toBe(true)
  kept.release()
  await whenReleased(all, NAME)
})

/** One who asks as a thread does, with messages. `end` is the thread's end. */
function threadAt(ask: Ask): {
  ask: (number: number, more?: object) => void
  told: ToThread[]
  proxy: Proxy
} {
  const told: ToThread[] = []
  const proxy = new Proxy(ask, (answer) => void told.push(answer))
  const wish = { lock: NAME, isShared: false, ifAvailable: false }
  return {
    told,
    proxy,
    ask: (number, more) => proxy.hear({ number, wish: { ...wish, ...more } } satisfies FromThread),
  }
}
test("the end of a thread gives back what it had, and takes back what it waited for", async () => {
  const table = new LockTable()
  const all = locksFrom(table.ask)
  const [one, other] = [threadAt(table.ask), threadAt(table.ask)]
  one.ask(1)
  other.ask(1)
  one.ask(2, { lock: "two" })
  const gone = whenReleased(all, NAME)
  other.proxy.endAll()
  one.proxy.endAll()
  await gone
  expect(one.told).toEqual([
    { number: 1, isGiven: true },
    { number: 2, isGiven: true },
  ])
  expect(other.told).toEqual([])
  expect(await isTaken(all, "two")).toBe(false)
})
test("what a thread asked for just before its end gets no lock any more", async () => {
  const table = new LockTable()
  const { ask, proxy, told } = threadAt(table.ask)
  proxy.endAll()
  ask(1)
  expect(told).toEqual([])
  expect(await isTaken(locksFrom(table.ask), NAME)).toBe(false)
})
