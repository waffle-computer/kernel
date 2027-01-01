import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Job } from "./command.ts"
import { Engine, Kernel } from "./names.ts"
import { packageScriptFor, PackageScript } from "./package-files.ts"
import { standInForBuild } from "./stand-in.ts"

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
test("a file stands in for the build's own until there is one, and never takes the place of that", () => {
  const folder = mkdtempSync(join(tmpdir(), "waffle-stand-in-"))
  const file = join(folder, "kernel-build.ts")
  try {
    standInForBuild(folder)
    expect(readFileSync(file, "utf8")).toContain('export const KERNEL_BUILD = "none"')
    writeFileSync(file, "built")
    standInForBuild(folder)
    expect(readFileSync(file, "utf8")).toBe("built")
  } finally {
    rmSync(folder, { recursive: true })
  }
})
