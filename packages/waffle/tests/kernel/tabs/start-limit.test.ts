import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import { takesTooLong } from "../../../kernel/tabs/start-limit.ts"

let waits: Mock<typeof setTimeout>
beforeEach(() => {
  const now = (look: () => void): unknown => queueMicrotask(look)
  waits = spyOn(globalThis, "setTimeout").mockImplementation(now as typeof setTimeout)
})
afterEach(() => waits.mockRestore())
const waited = (): number => waits.mock.calls.reduce((sum, [, ms]) => sum + ms!, 0)

test.each([
  [0, 20_000],
  [1, 40_000],
  [4, 320_000],
  // Whoever waits even longer has given up.
  [9, 320_000],
])("after %p failures in a row a start has %p ms", async (failures, ms) => {
  expect(await takesTooLong(() => false, failures)).toBe(true)
  expect(waited()).toBe(ms)
})
test("nobody waits on once the start is over", async () => {
  expect(await takesTooLong(() => waits.mock.calls.length === 3, 0)).toBe(false)
  expect(waits).toHaveBeenCalledTimes(3)
})
