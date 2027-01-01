/** Which browsers can't have a port between two Workers that may end together. */
import { expect, test } from "bun:test"
import { Handing } from "../../../kernel/lane/handing.ts"
import { safeHanding } from "../../../kernel/lane/sent-ports.ts"

test.each([
  ["Safari, and every browser on iOS", "Apple Computer, Inc.", Handing.Page],
  ["Chromium", "Google Inc.", Handing.Port],
  ["Firefox", "", Handing.Port],
])("%s", (_, vendor, handing) => {
  expect(safeHanding(vendor)).toBe(handing)
})
test("Bun, which has WebKit's engine and none of its ports", () => {
  expect(safeHanding()).toBe(Handing.Port)
})
