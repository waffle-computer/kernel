import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readlink, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEST_CAP_MS } from "./caps.ts"
import {
  installedToolchain,
  privateLibrary,
  readToolchain,
  stageLibrary,
  useToolchain,
} from "./library.ts"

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
  "a toolchain in another place gives the same SDK folder, which follows it",
  async () => {
    const here = readToolchain(installedToolchain())
    const sdk = await stageLibrary(false)
    const scratch = await mkdtemp(join(tmpdir(), "waffle-library-"))
    try {
      const copy = join(scratch, "sdk")
      await privateLibrary(sdk, copy)
      const link = join(copy, "lib/rustlib", here.host)
      const there = await elsewhere(here.source, join(scratch, "toolchain"))
      expect(there.directory).toBe(sdk.directory)

      await useToolchain(copy, there)
      expect(await readlink(link)).toBe(join(there.source, "lib/rustlib", here.host))

      await rm(there.source, { recursive: true })
      await useToolchain(copy, here)
      expect(await readlink(link)).toBe(join(here.source, "lib/rustlib", here.host))
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
