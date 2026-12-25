/** A copy of the kernel's crates, for tests that plant a fault there and build it. */
import { cpSync, mkdtempSync, rmSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { SCRATCH } from "../places.ts"

export const REPOSITORY = resolve(import.meta.dirname, "../../../../..")
export const CRATES = "crates/kernel"

/** Answers the root of the copy, which goes with this process. Without `CARGO_TARGET_DIR` everything is compiled there. */
export function copyCrates(name: string): string {
  const scratch = mkdtempSync(join(SCRATCH, name))
  process.on("exit", () => rmSync(scratch, { recursive: true }))
  process.env.CARGO_TARGET_DIR ??= join(scratch, "target")
  cpSync(join(REPOSITORY, CRATES), join(scratch, CRATES), {
    recursive: true,
    filter: (path) => basename(path) !== "target",
  })
  cpSync(join(REPOSITORY, "rust-toolchain.toml"), join(scratch, "rust-toolchain.toml"))
  return scratch
}
