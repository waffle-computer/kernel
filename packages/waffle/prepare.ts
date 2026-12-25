import { copyFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import {
  prepareWafflify,
  WAFFLIFY_ASSETS,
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
await buildNodeModules(root)
for (const asset of [WAFFLIFY_ASSETS.companion, WAFFLIFY_ASSETS.prepare, WAFFLIFY_ASSETS.checksums])
  copyFileSync(join(root, "interrupt", asset), join(root, "dist/interrupt", asset))
const required = [
  `dist/interrupt/${WAFFLIFY_ASSETS.companion}`,
  `dist/interrupt/${WAFFLIFY_ASSETS.prepare}`,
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
