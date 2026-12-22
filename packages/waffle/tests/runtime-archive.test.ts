import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runtimeArchive } from "../scripts/runtime-archive.ts"

const scratch = mkdtempSync(join(tmpdir(), "waffle-runtime-archive-"))
const given = process.env.RUNTIME_ARCHIVE
afterEach(() => {
  delete process.env.RUNTIME_ARCHIVE
  if (given !== undefined) process.env.RUNTIME_ARCHIVE = given
  rmSync(scratch, { recursive: true, force: true })
})

test("checks use the archive they are given and never pack another in its place", async () => {
  const archive = join(scratch, "runtime.tgz")
  writeFileSync(archive, "archive")
  process.env.RUNTIME_ARCHIVE = archive
  expect(await runtimeArchive(join(scratch, "unused"))).toBe(archive)
  process.env.RUNTIME_ARCHIVE = join(scratch, "missing.tgz")
  expect(runtimeArchive(join(scratch, "unused"))).rejects.toThrow("names no file")
})
