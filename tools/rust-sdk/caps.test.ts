import { YAML } from "bun"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { OWNED_CLEANUP_MS } from "../../packages/waffle/scripts/owned-command.ts"
import { DESCRIBE_MS } from "../../packages/waffle/testing/browser-processes.ts"
import { root } from "./cache.ts"
import {
  CargoCap,
  COMMAND_CAP_MS,
  LIST_CAP_MS,
  MINUTE_MS,
  NIGHTLY_INSTALL_CAP_MS,
  PROBE_CAP_MS,
  REPORT_MS,
  SUITES_CAP_MS,
  TEST_CAP_MS,
  TEST_COMMANDS_CAP_MS,
} from "./caps.ts"

const SUITES_COMMAND = "bun run test:rust-sdk"

interface Step {
  run?: string
  "timeout-minutes"?: number
}
interface Job {
  "timeout-minutes"?: number
  steps?: Step[]
}

/** The CI job and step that run the suites. */
function ciCaps() {
  const text = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")
  const { jobs } = YAML.parse(text) as { jobs: Record<string, Job> }
  const found = Object.values(jobs).flatMap((job) =>
    (job.steps ?? [])
      .filter((step) => step.run?.includes(SUITES_COMMAND))
      .map((step) => ({ job: job["timeout-minutes"], step: step["timeout-minutes"] })),
  )
  expect(found).toHaveLength(1)
  const [{ job, step }] = found
  if (!job || !step) throw new Error(`${SUITES_COMMAND} needs a step and a job timeout`)
  return { jobMs: job * MINUTE_MS, stepMs: step * MINUTE_MS }
}

test("every command of a test ends, with its cleanup, before the test's cap", () => {
  expect(COMMAND_CAP_MS).toBeLessThan(TEST_COMMANDS_CAP_MS)
  expect(TEST_COMMANDS_CAP_MS + PROBE_CAP_MS + OWNED_CLEANUP_MS).toBeLessThanOrEqual(TEST_CAP_MS)
  expect(CargoCap.Install + OWNED_CLEANUP_MS).toBeLessThan(TEST_CAP_MS)
})

test("a hung test ends before the run's cap, and the hang report before the run is stopped", () => {
  expect(TEST_CAP_MS).toBeLessThan(SUITES_CAP_MS)
  expect(LIST_CAP_MS + DESCRIBE_MS).toBeLessThan(REPORT_MS)
})

test("every command of the CI step ends before the step's cap, and the step before the job's", () => {
  const commands = [
    NIGHTLY_INSTALL_CAP_MS,
    CargoCap.Test,
    CargoCap.Install,
    SUITES_CAP_MS + REPORT_MS,
  ]
  const total = commands.reduce((sum, cap) => sum + cap + OWNED_CLEANUP_MS, 0)
  const { jobMs, stepMs } = ciCaps()
  expect(total).toBeLessThan(stepMs)
  expect(stepMs).toBeLessThan(jobMs)
})
