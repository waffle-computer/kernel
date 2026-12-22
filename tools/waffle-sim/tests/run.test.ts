import { expect, test } from "bun:test"
import { SeededDecisions } from "../decisions.ts"
import { prepareSubject, replayTrace, runCase } from "../run.ts"
import { fc, type Suite } from "../suite.ts"
import { formatTrace, parseTrace } from "../trace.ts"

test("an input that holds one list twice reads the same in the run and in its replay", async () => {
  const heard: unknown[] = []
  const suite: Suite = {
    name: "listens",
    input: fc.anything(),
    always: [],
    sometimes: [],
    mutants: [],
    delays: [0],
    prepare: async () => ({
      fingerprint: "none",
      run: async (_, input) => void heard.push(input),
    }),
  }
  const step = [0, 40]
  const input = { steps: [step, [1], step] }
  const subject = await prepareSubject(suite)
  const { lines } = await runCase(subject, { seed: 1n, input, decisions: new SeededDecisions(1n) })
  await replayTrace(subject, parseTrace(formatTrace(lines)))
  const read = { steps: [[0, 40], [1], [0, 40]] }
  expect(heard).toEqual([read, read])
})
