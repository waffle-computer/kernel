import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tally } from "../../../../../tools/waffle-sim/tests/suites/tally.ts"
import type { Suite } from "../engine.ts"
import { faultIn } from "../long-run.ts"

const SUITES = join(import.meta.dir, "../../../../../tools/waffle-sim/tests/suites")
const LONG = join(import.meta.dir, "../long.ts")
const FAULT = "split-add"
/** Only for one that does not refuse. */
const HANG_MS = 4_000

test.each([
  ["main.ts", true],
  // Each process finds it, and then ends with an error of its own.
  ["bad-exit.ts", false],
])("a long run looks for a fault with %s, and the answer is %p", async (program, isRight) => {
  const out = await mkdtemp(join(tmpdir(), "waffle-long-"))
  try {
    const part = faultIn(tally as Suite, FAULT, 20, join(SUITES, program))
    expect(await part.run({ seed: 0n, jobs: 2, seconds: Infinity, out })).toBe(isRight)
  } finally {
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
