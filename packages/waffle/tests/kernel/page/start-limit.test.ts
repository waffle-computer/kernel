import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { StartClock, TookTooLong, within, withSecond } from "../../../kernel/page/start-limit.ts"

const LOOKS = 20
const never = new Promise<never>(() => {})

let look = (): void => {}
let clocks: Mock<typeof setInterval>
let stops: Mock<typeof clearInterval>
/** Time passes only when a test looks. */
beforeEach(() => {
  const started = (each: () => void): number => {
    look = each
    return 1
  }
  clocks = spyOn(globalThis, "setInterval").mockImplementation(started as typeof setInterval)
  stops = spyOn(globalThis, "clearInterval").mockImplementation(() => {})
})
afterEach(() => {
  clocks.mockRestore()
  stops.mockRestore()
})
const looks = (count: number): void => {
  for (let i = 0; i < count; i++) look()
}
/** What `work` has come to by now. */
const soFar = (work: Promise<unknown>): Promise<unknown> =>
  Promise.race([work.catch((error: Error) => error.message), Bun.sleep(1).then(() => "waits")])

test.each([
  [0, 20],
  [1, 40],
  [4, 320],
  // Whoever waits even longer has given up.
  [9, 320],
])("after %p failures in a row a start has %p s", async (failures, seconds) => {
  const waiting = within(never, "it", { failures })
  looks(LOOKS - 1)
  expect(await soFar(waiting)).toBe("waits")
  look()
  expect(await soFar(waiting)).toBe(`nothing came from it for ${seconds} s`)
  expect(clocks.mock.calls.map(([, ms]) => ms! * LOOKS)).toEqual([seconds * 1000])
})
test("whatever comes gives the rest as long again", async () => {
  const clock = new StartClock("it")
  const waiting = clock.wait(never)
  looks(LOOKS - 1)
  clock.moved()
  looks(LOOKS - 1)
  expect(await soFar(waiting)).toBe("waits")
  look()
  expect(await soFar(waiting)).toContain("nothing came")
})
test("the clock stops when the wait is over, however it ends", async () => {
  expect(await within(Promise.resolve("here"), "it")).toBe("here")
  expect(stops).toHaveBeenCalledTimes(1)
  expect(await soFar(within(Promise.reject(new Error("no script")), "it"))).toBe("no script")
  expect(stops).toHaveBeenCalledTimes(2)
})
test("only silence gets a second start, and that one has longer", async () => {
  const given: unknown[] = []
  const fails = (error: Error) =>
    withSecond(
      async (limit) => {
        given.push(limit)
        throw error
      },
      { failures: 2, limitMs: 40 },
    )
  expect(await soFar(fails(new TookTooLong("silent")))).toBe("silent")
  expect(given).toEqual([
    { failures: 2, limitMs: 40 },
    { failures: 3, limitMs: 40 },
  ])
  given.length = 0
  expect(await soFar(fails(new Error("no script")))).toBe("no script")
  expect(given).toHaveLength(1)
})
