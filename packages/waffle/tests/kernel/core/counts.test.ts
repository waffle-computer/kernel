import { expect, test } from "bun:test"
import { join } from "node:path"
import { positiveCount } from "./counts.ts"

test("a count must advance the loop and have a safe integer end", () => {
  for (const value of ["", "0", "-1", "1.5", "word", "Infinity", Number.MAX_SAFE_INTEGER + 1])
    expect(() => positiveCount(value, "seed count")).toThrow("expected a positive seed count")
  expect(positiveCount("1", "seed count")).toBe(1)
})

for (const script of ["proc-files", "proc-names"]) {
  test(`${script} rejects an empty run before loading a core`, () => {
    for (const count of ["0", "word"]) {
      const run = Bun.spawnSync([process.execPath, join(import.meta.dir, `${script}.ts`), count])
      expect(run.exitCode).not.toBe(0)
      expect(run.stderr.toString()).toContain("expected a positive seed count")
    }
  })
}

test("a valid share with no cases fails instead of reporting an empty result", () => {
  const script = join(import.meta.dir, "hard-tests.ts")
  const run = Bun.spawnSync([process.execPath, script, "elsewhere", "12", "13"])
  expect(run.exitCode).not.toBe(0)
  expect(run.stderr.toString()).toContain("no cases selected for elsewhere")
})
