/** What a Worker keeps of its own words doesn't grow with how often programs make it say something. */
import { expect, test } from "bun:test"
import { KeptText } from "../../../kernel/worker/kept-text.ts"

const LINES = 10_000

test("a Worker keeps the last of what it has said, and not all of it", () => {
  const kept = new KeptText()
  kept.add("first\n")
  expect(`${kept}`).toBe("first\n")
  for (let line = 0; line < LINES; line++) kept.add(`no instance of ${line}\n`)
  expect(`${kept}`).toEndWith(`no instance of ${LINES - 2}\nno instance of ${LINES - 1}\n`)
  expect(`${kept}`).not.toContain("first")
  expect(`${kept}`.length).toBeLessThan(LINES * 10)
})
