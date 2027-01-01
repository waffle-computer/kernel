/** Threads of a program call `exec` at once. What the slower one has reserved for its next program is free again. */
import { afterAll, expect, test } from "bun:test"
import { G, Job } from "../../../kernel/tables/layout.ts"
import { ProgramStarts } from "../program-start.ts"
import { chooseForFile } from "../scene.ts"
import { leave, outcome, PROGRAM, runs, scene, type Thread, Who } from "./exec-scene.ts"

await chooseForFile(afterAll)

/** The arguments take three blocks. */
const BYTES = 3 * 65536
const NEXT = { path: "/bin/next", args: new Uint8Array(0), name: "next" }

function exec({ slot, kernel }: Thread): void {
  const block = kernel.changes.reserve(slot, BYTES)
  expect(block).toBeGreaterThanOrEqual(0)
  const job = { kind: Job.Exec, module: PROGRAM, block, value: 0, bytes: BYTES, arena: 0, from: 0 }
  new ProgramStarts(kernel).replace(slot, job, NEXT)
}

test.each([
  { about: "only the first thread", callers: [Who.First] },
  { about: "only another thread", callers: [Who.Second] },
  { about: "the first thread, and then another one", callers: [Who.First, Who.Second] },
  { about: "another one, and then the first thread", callers: [Who.Second, Who.First] },
  { about: "all three", callers: [Who.Third, Who.First, Who.Second] },
])("no block stays when exec is called by: $about", ({ callers }) => {
  const all = scene()
  const { words } = all.page
  const before = Atomics.load(words, G.Blocks)
  for (const caller of callers) exec(all[caller])
  for (const thread of [all.second, all.third, all.first]) leave(thread)
  expect(outcome(all)).toBe(runs())
  expect(Atomics.load(words, G.Blocks)).toBe(before)
})
