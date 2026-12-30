import { expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tally } from "../../../../../tools/waffle-sim/tests/suites/tally.ts"
import type { Suite } from "../engine.ts"
import { faultIn, listOf, type Part, runParts } from "../long-run.ts"
import { Outcome } from "../outcome.ts"
import { Ending } from "./ending-program.ts"

const SUITES = join(import.meta.dir, "../../../../../tools/waffle-sim/tests/suites")
const LONG = join(import.meta.dir, "../long.ts")
const FAULT = "split-add"
/** Only for one that does not refuse. */
const HANG_MS = 4_000

test.each([
  ["main.ts", Outcome.COMPLETE],
  // Each process finds it, and then ends with an error of its own.
  ["bad-exit.ts", Outcome.FAILED],
  // Only the process that repeats what they have found does.
  ["bad-replay.ts", Outcome.FAILED],
])("a long run looks for a fault with %s, and the answer is %p", async (program, outcome) => {
  const out = await mkdtemp(join(tmpdir(), "waffle-long-"))
  try {
    const part = faultIn(tally as Suite, FAULT, 20, join(SUITES, program))
    expect(await part.run({ seed: 0n, jobs: 2, seconds: Infinity, out })).toBe(outcome)
  } finally {
    await rm(out, { recursive: true, force: true })
  }
})

test("a long run goes on after seeds that do not find the fault", async () => {
  const out = await mkdtemp(join(tmpdir(), "waffle-long-"))
  const log = spyOn(console, "log").mockImplementation(() => {})
  try {
    const part = faultIn(tally as Suite, "rare-loss", 2_000, join(SUITES, "main.ts"))
    expect(await part.run({ seed: 0n, jobs: 1, seconds: Infinity, out })).toBe(Outcome.COMPLETE)
    const said = log.mock.calls.flat().join("\n")
    const seed = BigInt(/first with seed (0x[\da-f]+)/.exec(said)![1]!)
    // The first ten are the first batch.
    expect(seed).toBeGreaterThanOrEqual(10n)
  } finally {
    log.mockRestore()
    await rm(out, { recursive: true, force: true })
  }
})

test.each([
  ["--jobs", "0"],
  ["--jobs", "abc"],
  ["--seconds", "60s"],
  ["--seconds", "0"],
  ["--only", "disk-roots,disk-fxied"],
  ["--only", "disk-roots,"],
])("a long run refuses %s %s", async (option, value) => {
  // The last one of each option counts.
  const args = ["--only", "disk-roots", "--seconds", "1", "--seed", "0", option, value]
  const run = Bun.spawn([process.execPath, LONG].concat(args), {
    stdio: ["ignore", "ignore", "pipe"],
    timeout: HANG_MS,
    killSignal: "SIGKILL",
  })
  expect(await new Response(run.stderr).text()).toContain(value.split(",").at(-1)!)
  expect(await run.exited).toBe(1)
})

const ENDING_PROGRAM = join(import.meta.dir, "ending-program.ts")
const [LIMIT, NO_LIMIT] = [60, Infinity] as const
const runFor = (seconds: number) => ({ seed: 0n, jobs: 2, seconds, out: "" })
test.each([
  [[Ending.COMPLETE], NO_LIMIT, Outcome.COMPLETE],
  [[Ending.COMPLETE], LIMIT, Outcome.COMPLETE],
  [[Ending.COMPLETE, Ending.CUT_OFF], LIMIT, Outcome.CUT_OFF],
  // Nobody has asked for a part of it.
  [[Ending.COMPLETE, Ending.CUT_OFF], NO_LIMIT, Outcome.FAILED],
  [[Ending.CUT_OFF, Ending.FAILED], LIMIT, Outcome.FAILED],
  [[Ending.COMPLETE, Ending.SILENT], LIMIT, Outcome.FAILED],
  [[Ending.COMPLETE, Ending.BREAKS], LIMIT, Outcome.FAILED],
] as const)("a list whose shares end %j in %p s is %s", async (endings, seconds, outcome) => {
  expect(await listOf("a list", ENDING_PROGRAM, ...endings).run(runFor(seconds))).toBe(outcome)
})

const endsAs = (outcome: Outcome): Part => ({ name: outcome, run: async () => outcome })
test.each([
  [[Outcome.COMPLETE, Outcome.COMPLETE], Outcome.COMPLETE, "complete, 2 of 2 parts"],
  [[Outcome.CUT_OFF, Outcome.COMPLETE], Outcome.CUT_OFF, "cut off, 1 of 2 parts"],
  [[Outcome.FAILED, Outcome.COMPLETE], Outcome.FAILED, "failed has failed, so the rest"],
] as const)("the last line of a long run with %j says %s", async (parts, outcome, says) => {
  const log = spyOn(console, "log").mockImplementation(() => {})
  try {
    expect(await runParts(parts.map(endsAs), runFor(LIMIT))).toBe(outcome)
    expect(log.mock.calls.at(-1)![0]).toContain(says)
  } finally {
    log.mockRestore()
  }
})
