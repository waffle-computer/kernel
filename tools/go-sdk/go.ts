/** Runs the pinned Go for Waffle: `bun tools/go-sdk/go.ts build -o tool.wasm ./cmd/tool`. */
import { spawnSync } from "node:child_process"
import { join, resolve } from "node:path"
import { goBuildEnvironment, installGo } from "./sdk.ts"

const FAILED = 1
const directory = resolve(import.meta.dirname, "../../.build/go-sdk")
const sdk = await installGo({ directory })
const { status, error } = spawnSync(join(sdk.goroot, "bin/go"), process.argv.slice(2), {
  env: goBuildEnvironment(sdk),
  stdio: "inherit",
})
if (error) throw error
process.exitCode = status ?? FAILED
