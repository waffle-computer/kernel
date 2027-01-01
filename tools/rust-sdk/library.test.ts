import { expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEST_CAP_MS } from "./caps.ts"
import { installedToolchain, readToolchain, stageLibrary } from "./library.ts"

/** The same toolchain in another folder, on a computer where Cargo names another system. */
async function elsewhere(source: string, directory: string) {
  await mkdir(join(directory, "bin"), { recursive: true })
  await symlink(join(source, "lib"), join(directory, "lib"))
  for (const name of ["rustc", "cargo-clippy", "clippy-driver"])
    await symlink(join(source, "bin", name), join(directory, "bin", name))
  const cargo = join(directory, "bin/cargo")
  const real = join(source, "bin/cargo")
  await writeFile(cargo, `#!/bin/sh\n"${real}" "$@" | sed 's/^os: .*/os: Another Linux/'\n`)
  await chmod(cargo, 0o755)
  return readToolchain(directory)
}

test(
  "a toolchain in another place gives the same SDK folder",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-library-"))
    try {
      const source = installedToolchain()
      const there = await elsewhere(source, join(scratch, "toolchain"))
      expect(there.source).not.toBe(source)
      expect(there.directory).toBe(readToolchain(source).directory)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)

test(
  "nothing in the SDK folder links to the toolchain it was made from",
  async () => {
    const { directory } = await stageLibrary(false)
    const inside = realpathSync(directory) + "/"
    const entries = await readdir(directory, { recursive: true, withFileTypes: true })
    const links = entries.filter((entry) => entry.isSymbolicLink())
    const targets = links.map((entry) => realpathSync(join(entry.parentPath, entry.name)))
    expect(entries.some((entry) => entry.name.startsWith("libLLVM"))).toBe(true)
    expect(targets.filter((target) => !target.startsWith(inside))).toEqual([])
  },
  TEST_CAP_MS,
)
