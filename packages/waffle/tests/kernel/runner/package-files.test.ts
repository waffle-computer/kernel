import { expect, test } from "bun:test"
import type { Job } from "./command.ts"
import { Engine, Kernel } from "./names.ts"
import { packageScriptFor, PackageScript } from "./package-files.ts"

const job = (suite: string, engine: Engine): Job => ({
  suite,
  engine,
  kernel: Kernel.New,
  part: "1/1",
})
const ON_LINUX = job("on-linux", Engine.Linux)
const WHOLE = "host-calls"
const scriptFor = (...jobs: readonly Job[]): PackageScript | undefined =>
  packageScriptFor(jobs, (suite) => suite === WHOLE)

test("jobs that only ask Linux need no kernel, and one other job needs it", () => {
  expect(scriptFor(ON_LINUX, ON_LINUX)).toBeUndefined()
  expect(scriptFor(ON_LINUX, job("written", Engine.Bun))).toBe(PackageScript.KERNEL)
})
test("a suite that uses the whole package gets all of it", () => {
  expect(scriptFor(ON_LINUX, job("written", Engine.Bun), job(WHOLE, Engine.Bun))).toBe(
    PackageScript.ALL,
  )
})
