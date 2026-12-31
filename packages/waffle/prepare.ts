import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import {
  KERNEL,
  prepareKernel,
  prepareWafflify,
  WAFFLIFY,
  wasiCommandBundle,
  programToolsDestination,
} from "./tooling/program-tools-package.js"

const root = import.meta.dir
if (typeof Bun.Transpiler !== "function") {
  throw new Error(
    "Waffle prepare requires Bun's TypeScript build tools; install with Bun rather than a package manager that skips prepare scripts.",
  )
}
const { buildNodeModules } = await import("./build")
prepareWafflify(root)
prepareKernel(root)
await buildNodeModules(root)
for (const { folder, modules, checksums } of [WAFFLIFY, KERNEL]) {
  const target = join(root, "dist", folder)
  mkdirSync(target, { recursive: true })
  for (const file of modules.concat(checksums))
    copyFileSync(join(root, folder, file), join(target, file))
}
const required = [
  "tooling/program/program-build-tools.ts",
  join(programToolsDestination, wasiCommandBundle),
  "dist/tooling/program/program-build-tools.js",
  "dist/index.js",
  "dist/kernel/node/entry.js",
  "dist/kernel/node/machine.js",
  "dist/kernel/node/program.js",
  "dist/kernel/page/disk-worker.js",
  "dist/link/index.js",
  "dist/preview/index.js",
  "dist/support.js",
  "dist/vite.js",
]
const missing = required.filter((path) => !existsSync(join(root, path)))
if (missing.length)
  throw new Error(`Waffle prepare did not emit required Node entry points: ${missing.join(", ")}`)
