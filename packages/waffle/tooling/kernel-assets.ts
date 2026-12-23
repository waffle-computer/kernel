/** The modules of the kernel's core as a build leaves them. The repository has only their source. */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { canonicalRepository } from "./program-tools-package.ts"

export const KERNEL_ASSETS = {
  /** Below `packages/waffle`. */
  directory: "kernel/core/modules",
  modules: ["kernel.wasm", "bridge.wasm", "bridge-shared.wasm"],
  checksums: "modules.sha256",
  inputHash: "modules.input-hash",
} as const

export function kernelChecksums(root: string): string {
  const sums = KERNEL_ASSETS.modules.map((name) => {
    const bytes = readFileSync(join(root, KERNEL_ASSETS.directory, name))
    return `${createHash("sha256").update(bytes).digest("hex")}  ${name}\n`
  })
  return sums.join("")
}
export function verifyKernel(root: string): void {
  const expected = readFileSync(
    join(root, KERNEL_ASSETS.directory, KERNEL_ASSETS.checksums),
    "utf8",
  )
  if (kernelChecksums(root) !== expected)
    throw new Error("the modules of the kernel's core are not those that were built")
}
/** Only in this repository. The package that others install does not have the kernel yet, see `files` in `package.json`. */
export function prepareKernel(root: string): void {
  const repository = resolve(root, "../..")
  if (resolve(root) !== join(repository, "packages/waffle") || !canonicalRepository(repository))
    return
  execFileSync(process.execPath, [join(root, "scripts/build-kernel.ts")], { stdio: "inherit" })
}
