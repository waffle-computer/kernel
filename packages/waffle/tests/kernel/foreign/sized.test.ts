/** What `suites/foreign-sizes.ts` measures must be a program, and one of the size that it says. */
import { expect, test } from "bun:test"
import { sized } from "./sized.ts"

const MB = 1e6

test.each([1, 10])("a program of %d MB is one, and each mark makes another", (size) => {
  const [one, other] = [sized(size * MB, 1), sized(size * MB, 2)]
  expect(WebAssembly.validate(one)).toBe(true)
  expect(Math.abs(one.length / MB - size)).toBeLessThan(size / 10)
  expect(Buffer.compare(one, other)).not.toBe(0)
  expect(other.length).toBe(one.length)
})
