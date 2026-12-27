import { afterEach, expect, test } from "bun:test"
import {
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runtimeArchive } from "../scripts/runtime-archive.ts"
import { packForApp } from "./kernel/runner/vite-app.ts"
import viteApp from "./kernel/suites/vite-app.ts"

/** Only what hangs takes so long. */
const PACK_LIMIT_MS = 300_000
const INSTALLER = join(import.meta.dir, "../dist/tooling/program/wasi-libc-install.js")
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

// The C programs of a run are built beside it, and the installer of their C library is in `dist`.
test(
  "the pack for the Vite app leaves the installer that other builds use where it is",
  async () => {
    delete process.env.RUNTIME_ARCHIVE
    // While the file is open, no new one can get its number.
    const open = openSync(INSTALLER, "r")
    try {
      expect(await packForApp(join(scratch, "packed"))).toEndWith(".tgz")
      const { dev, ino } = fstatSync(open)
      expect(statSync(INSTALLER)).toMatchObject({ dev, ino })
    } finally {
      closeSync(open)
    }
    expect(viteApp.usesPackage).toBe(true)
  },
  PACK_LIMIT_MS,
)

test("the package smoke test uses the archive the variable names", () => {
  const smoke = join(import.meta.dir, "../tooling/tarball-smoke.ts")
  const env = { ...process.env, RUNTIME_ARCHIVE: join(scratch, "missing.tgz") }
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, smoke], { env, stderr: "pipe" })
  expect(exitCode).not.toBe(0)
  expect(stderr.toString()).toContain("RUNTIME_ARCHIVE names no file")
})
