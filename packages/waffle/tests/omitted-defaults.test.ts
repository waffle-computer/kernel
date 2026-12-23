import { expect, test } from "bun:test"
import { omittedOr } from "../core/control/omitted.js"
import { MemoryGroups } from "../group/state.js"

test("an omitted value takes the fallback; null and falsy values are kept", () => {
  expect(omittedOr(undefined, "/")).toBe("/")
  expect(omittedOr(null, "/")).toBeNull()
  expect(omittedOr(0, 7)).toBe(0)
  expect(omittedOr("", "/")).toBe("")
})

test("memory groups refuse null member pages and default omitted ones to the maximum", () => {
  // @ts-expect-error an untyped host caller can pass null
  expect(() => new MemoryGroups({ memberPages: null })).toThrow(
    new RangeError("memory group memberPages must be a positive integer"),
  )
  expect(new MemoryGroups({ maximumPages: 64 }).policy.memberPages).toBe(64)
})
