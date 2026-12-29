import { expect, test } from "bun:test"
import { History, type Proposal } from "./proc-history.ts"

const answers = ["!00000000", "00000000"]
const words = ["process 3, word 11: 18 and 19"]

test("the proc writer reports every changed step and keeps the restore marks", () => {
  const messages: string[] = []
  const proposal: Proposal = { rows: [], report: (message) => messages.push(message) }
  const history = new History(1, answers, proposal)
  expect(history.check(5, "chmod", "63", words)).toBe(true)
  expect(history.check(5, "stat", "0")).toBe(false)
  history.end()
  expect(messages).toHaveLength(2)
  expect(messages[0]).toContain("seed 1, step 0")
  expect(messages[0]).toContain(`restore\n5 chmod: 63\n${words[0]}`)
  expect(messages[1]).toContain("seed 1, step 1")
  expect(messages[1]).toContain("keep\n5 stat: 0")
  expect(proposal.rows[0]).toMatch(/^![0-9a-f]{16}$/)
})

test("the ordinary proc check rejects a changed reply", () => {
  const history = new History(1, answers)
  expect(() => history.check(5, "stat", "0")).toThrow("seed 1, step 0")
})

test("a missing final step gives its seed and position and cannot replace the row", () => {
  const proposal: Proposal = { rows: [], report() {} }
  const history = new History(2, answers, proposal)
  history.check(5, "chmod", "63", words)
  expect(() => history.end()).toThrow("seed 2, step 1: missing step")
  expect(proposal.rows).toHaveLength(0)
})
