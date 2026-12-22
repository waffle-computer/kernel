import { expect, test } from "bun:test"
import { canonical, digestOf } from "../canonical.ts"

test("a stack reads the same wherever the code was loaded from", () => {
  const sent = (url: string) => ({ message: `Error: broken\n    at run (${url}:3:7)\nafter it` })
  expect(digestOf(sent("blob:first"))).toBe(digestOf(sent("blob:second")))
  expect(canonical(sent("blob:first"))).toBe('{"message":"Error: broken\\nafter it"}')
})

test("a text that only looks like a stack at a glance is kept whole", () => {
  expect(canonical("at noon\nlook at it")).toBe('"at noon\\nlook at it"')
})
