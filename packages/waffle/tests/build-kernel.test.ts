import { expect, test } from "bun:test"
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CHILD_LIMIT_MS } from "./subprocess-caps.ts"

const script = join(import.meta.dir, "../scripts/build-kernel.ts")
for (const args of [[], ["--help"], ["-out"], ["out", "extra"]])
  test(`build-kernel rejects ${JSON.stringify(args)} before creating a directory`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "waffle-build-kernel-"))
    try {
      const result = Bun.spawnSync([process.execPath, script].concat(args), {
        cwd,
        env: { PATH: cwd },
        timeout: CHILD_LIMIT_MS,
      })
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString().trim()).toBe("Usage: bun scripts/build-kernel.ts DIRECTORY")
      expect(readdirSync(cwd)).toEqual([])
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
