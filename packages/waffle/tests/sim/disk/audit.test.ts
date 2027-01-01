import { expect, test } from "bun:test"
import { factsIn } from "./audit.ts"
import { TOP } from "./model.ts"

const facts = { number: 1, changed: 1n, modified: 1n, contents: 0n, accessed: 1n }

test("a mount has to say the times of the top directory too", () => {
  const found = [{ path: "/a", facts: { ...facts, number: 2 } }]
  expect(factsIn(found, facts).get(TOP)).toBe(facts)
  expect(() => factsIn(found, undefined)).toThrow("the top directory has no times")
})
