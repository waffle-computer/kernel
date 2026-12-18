import { expect, test } from "bun:test"

const PAST_BUN_DEFAULT_MS = 6000

test("a test slower than Bun's own 5 s limit", async () => {
  await Bun.sleep(PAST_BUN_DEFAULT_MS)
  expect(true).toBe(true)
})
