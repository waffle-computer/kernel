/** How the page calls code that isn't ours. */
import { afterEach, expect, spyOn, test } from "bun:test"
import { Listeners, reportLater, takePart, tell } from "../../../../../kernel/page/own/callbacks.ts"
import { nextTurn, TurnShare } from "../../../../../kernel/page/own/turns.ts"

const reported: unknown[] = []
const report = spyOn(globalThis, "reportError")
report.mockImplementation((error) => void reported.push(error))
afterEach(() => void (reported.length = 0))
const fail = (): never => {
  throw new Error("mine")
}

test("one that takes part fails the operation, also when it answers something", async () => {
  const got: number[] = []
  takePart((one: number, other: number) => void got.push(one, other), "no", 1, 2)
  expect(got).toEqual([1, 2])
  expect(() => takePart(fail, "no")).toThrow("mine")
  expect(() => takePart(() => null, "no answers")).toThrow(new TypeError("no answers"))
  // Its own error is heard of by nobody, and is no unhandled rejection either.
  expect(() => takePart(() => Promise.reject(new Error("late")), "no")).toThrow(TypeError)
  await nextTurn()
  expect(reported).toEqual([])
})
test("what a listener throws is reported in a turn of its own", async () => {
  tell(fail)
  tell(() => Promise.reject(new Error("late")))
  for (let step = 0; step < 100; step++) await Promise.resolve()
  expect(reported).toEqual([])
  await Bun.sleep(1)
  expect(reported.map(String)).toEqual(["Error: mine", "Error: late"])
  reportLater("this too")
  await Bun.sleep(1)
  expect(reported).toHaveLength(3)
})
test("each listener hears of everything, whatever the others do", async () => {
  const listeners = new Listeners<[number]>()
  const heard: string[] = []
  listeners.add(fail)
  const listener = (news: number): void => void heard.push(`a${news}`)
  const leave = listeners.add(listener)
  listeners.add(listener)
  listeners.tell(1)
  leave()
  leave()
  listeners.tell(2)
  expect(heard).toEqual(["a1", "a1", "a2"])
  await Bun.sleep(1)
  expect(reported).toHaveLength(2)
})
test("a listener is never called inside itself, but afterwards", () => {
  const listeners = new Listeners<[number]>()
  const steps: string[] = []
  listeners.add((news) => {
    steps.push(`begin ${news}`)
    if (news < 3) listeners.tell(news + 1)
    steps.push(`end ${news}`)
  })
  listeners.tell(1)
  expect(steps).toEqual(["begin 1", "end 1", "begin 2", "end 2", "begin 3", "end 3"])
})
test("a listener that leaves while it runs hears of nothing more", () => {
  const listeners = new Listeners<[number]>()
  const heard: number[] = []
  const leave = listeners.add((news) => {
    heard.push(news)
    listeners.tell(news + 1)
    leave()
  })
  listeners.tell(1)
  listeners.tell(5)
  expect(heard).toEqual([1])
})
test("one who comes while the others are told hears of the next one", () => {
  const listeners = new Listeners<[number]>()
  const heard: number[] = []
  const leave = listeners.add(() => {
    leave()
    listeners.add((news) => void heard.push(news))
  })
  listeners.tell(1)
  listeners.tell(2)
  expect(heard).toEqual([2])
})
test("a command's streams share a turn, and small pieces count too", async () => {
  const share = new TurnShare()
  expect(share.spend(200 * 1024)).toBeUndefined()
  const first = share.spend(100 * 1024)
  expect(first).toBeInstanceOf(Promise)
  // Another stream of the same command waits for the same turn.
  expect(share.spend(1)).toBe(first)
  await first
  let pieces = 1
  while (!share.spend(1)) pieces++
  expect(pieces).toBe(32)
})
