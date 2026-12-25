/** How long a test may take before it counts as hung, however it is started. */
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startOwned } from "../scripts/owned-command.ts"
import { TEST_HANG_CAP_FLAG, TEST_HANG_CAP_MS } from "../scripts/test-unit.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const PACKAGE = resolve(import.meta.dir, "..")
const CHECKOUT = resolve(PACKAGE, "../..")
/** Bun's own limit is 5 s. */
const SLOW_MS = 5500
const HANGS_MS = 60_000
/** Bun goes back to its own limit after the first file. */
const FIRST = "first.test.ts"
const SLOW = "slow.test.ts"

let folder: string
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "waffle-hang-cap-"))
  const waits = (ms: number, limit = "") => `test("waits", () => Bun.sleep(${ms})${limit})`
  const write = (name: string, ...tests: string[]) =>
    writeFileSync(join(folder, name), ['import { test } from "bun:test"'].concat(tests).join("\n"))
  write(FIRST, waits(1), waits(HANGS_MS, ", 100"))
  write(SLOW, waits(SLOW_MS))
})
afterAll(() => rmSync(folder, { recursive: true, force: true }))

/** How many of the tests pass and fail, and after how long the failed ones were stopped. */
async function run(cwd: string, flags: readonly string[]): Promise<string[]> {
  const command = [process.execPath, "test"].concat(flags, join(folder, FIRST), join(folder, SLOW))
  const { stdout, stderr } = await startOwned(command, {
    cwd,
    // For GitHub, Bun says every failure a second time.
    env: { ...process.env, GITHUB_ACTIONS: undefined },
    output: "pipe",
    timeoutMs: CHILD_LIMIT_MS,
  }).result
  return Array.from(
    (stdout + stderr).matchAll(/\d+ (?:pass|fail)$|timed out after \d+ms/gm),
    ([it]) => it,
  )
}

test.concurrent.each([
  ["by hand in the package", PACKAGE, []],
  ["by hand in the checkout's root", CHECKOUT, []],
  ["by hand, side by side", PACKAGE, ["--parallel=2"]],
  ["as the full suite does it", PACKAGE, ["--parallel=2", TEST_HANG_CAP_FLAG]],
])("a test may take longer than Bun's 5 s in every file: %s", async (_, cwd, flags) => {
  // Only the one with a limit of its own is stopped.
  expect(await run(cwd, flags)).toEqual(["timed out after 100ms", "2 pass", "1 fail"])
})
test.concurrent.each([
  [["--timeout=200"]],
  [["--timeout", "200"]],
  [["--parallel=2", "--timeout=200"]],
])("a limit on the command line counts in every file: %p", async (flags) => {
  const said = await run(PACKAGE, flags)
  expect(said.toSorted()).toEqual([
    "1 pass",
    "2 fail",
    "timed out after 100ms",
    "timed out after 200ms",
  ])
})
test("a test that starts one other process after another has time for each", () => {
  expect(testCap()).toBeLessThanOrEqual(TEST_HANG_CAP_MS)
})
