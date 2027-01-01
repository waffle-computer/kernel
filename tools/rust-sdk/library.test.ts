import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEST_CAP_MS } from "./caps.ts"
import { installedToolchain, readToolchain, stageCompiler } from "./library.ts"

const added = "bin/llvm-added"

/**
 * The same toolchain in another folder, made of links, on a computer where Cargo names another
 * system. Somebody added a tool to it.
 */
async function elsewhere(source: string, directory: string) {
  await mkdir(join(directory, "bin"), { recursive: true })
  execFileSync("cp", ["-rs", join(source, "lib"), join(directory, "lib")])
  for (const name of ["rustc", "cargo-clippy", "clippy-driver"])
    await symlink(join(source, "bin", name), join(directory, "bin", name))
  const cargo = join(directory, "bin/cargo")
  const real = join(source, "bin/cargo")
  await writeFile(cargo, `#!/bin/sh\n"${real}" "$@" | sed 's/^os: .*/os: Another Linux/'\n`)
  await chmod(cargo, 0o755)
  const tools = readToolchain(directory)
  await writeFile(join(directory, "lib/rustlib", tools.host, added), "")
  return tools
}

test(
  "a toolchain in another place gives the same SDK folder, which doesn't need it",
  async () => {
    const scratch = await mkdtemp(join(tmpdir(), "waffle-library-"))
    try {
      const source = installedToolchain()
      const there = await elsewhere(source, join(scratch, "toolchain"))
      expect(there.directory).toBe(readToolchain(source).directory)

      const sdk = join(scratch, "sdk")
      await stageCompiler(sdk, there)
      const entries = await readdir(sdk, { recursive: true, withFileTypes: true })
      expect(entries.filter((entry) => entry.isSymbolicLink())).toEqual([])
      expect(existsSync(join(sdk, "lib/rustlib", there.host, added))).toBe(false)

      await rm(there.source, { recursive: true })
      const rustc = join(sdk, "bin/rustc")
      const sysroot = execFileSync(rustc, ["--print", "sysroot"], { encoding: "utf8" })
      expect(sysroot.trim()).toBe(sdk)
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
