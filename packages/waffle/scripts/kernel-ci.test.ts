// Imported by tooling/ci-paths.test.ts: one job builds the kernel's core, and nobody who takes it can build it again.
import { YAML } from "bun"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { KERNEL_ASSETS } from "../tooling/kernel-assets.ts"

interface Step {
  id?: string
  uses?: string
  if?: string
  run?: string
  with?: Record<string, unknown>
}
const repository = resolve(import.meta.dir, "../../..")
const read = (path: string): unknown =>
  YAML.parse(readFileSync(resolve(repository, path), "utf8"))
const { jobs } = read(".github/workflows/ci.yml") as { jobs: Record<string, { steps: Step[] }> }
const install = "./.github/actions/kernel-wasm"
const artifact = "waffle-kernel-wasm"
const directory = `packages/waffle/${KERNEL_ASSETS.directory}`
const build = "node packages/waffle/scripts/build-kernel.ts"
const isMissing = "steps.kernel-artifact.outputs.cache-hit != 'true'"

function theOne(steps: readonly Step[], match: (step: Step) => boolean): Step {
  const found = steps.filter(match)
  expect(found).toHaveLength(1)
  return found[0]!
}

test("one job builds the kernel's core when its exact inputs are new, and checks it before others take it", () => {
  const { steps } = jobs.artifacts!
  const key = theOne(steps, ({ id }) => id === "kernel-key")
  expect(key.run).toBe(`${build} --cache-key >> "$GITHUB_OUTPUT"`)
  const cache = theOne(steps, ({ id }) => id === "kernel-artifact")
  expect(cache.with).toEqual({ path: directory, key: "${{ steps.kernel-key.outputs.key }}" })
  const compile = theOne(steps, ({ run }) => run === build)
  expect(compile.if).toBe(isMissing)
  const rust = theOne(steps, (step) => step.with?.targets === "wasm32-unknown-unknown")
  expect(rust.if).toContain(isMissing)
  const check = theOne(steps, ({ run }) => run === `${build} --verify`)
  const upload = theOne(steps, (step) => step.with?.name === artifact)
  expect(check.if ?? upload.if).toBeUndefined()
  expect(upload.with?.path).toBe(directory)
  const order = [key, cache, rust, compile, check, upload].map((step) => steps.indexOf(step))
  expect(order).toEqual(order.toSorted((a, b) => a - b))
})

test("each job that prepares the package takes the kernel's core first and can't build it", () => {
  const action = read(`${install}/action.yml`) as { runs: { steps: Step[] } }
  const [transfer, check] = action.runs.steps
  expect(transfer?.with).toEqual({ name: artifact, path: directory })
  expect(check?.run?.trim()).toBe(
    `${build} --verify\necho 'WAFFLE_KERNEL_PREBUILT=1' >> "$GITHUB_ENV"`,
  )
  const consumers = Object.entries(jobs).filter(([, { steps }]) =>
    steps.some(({ run }) => run?.includes("prepare:package")),
  )
  expect(consumers.length).toBeGreaterThan(0)
  for (const [name, { steps }] of consumers) {
    const taken = steps.findIndex(({ uses }) => uses === install)
    const prepared = steps.findIndex(({ run }) => run?.includes("prepare:package"))
    expect(taken, name).toBeGreaterThanOrEqual(0)
    expect(taken, name).toBeLessThan(prepared)
  }
})
