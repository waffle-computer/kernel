import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { releaseDownload } from "../../../tools/ci-release-download.ts"
import { dependencyLicenses } from "../../../tools/cargo-about.ts"
import { buildServer } from "./build-server.ts"

const server = resolve(import.meta.dir, "../server")
const muslTargets = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"]

const [out, ...targets] = process.argv.slice(2)
if (!out || !targets.length || targets.some((target) => !muslTargets.includes(target)))
  throw new Error("Usage: bun scripts/stage-server.ts DIR MUSL_TARGET [MUSL_TARGET]")

const output = resolve(out)
mkdirSync(output)
const scratch = mkdtempSync(join(output, "license-tool-"))
try {
  const licenses = await dependencyLicenses(scratch, server, targets, releaseDownload)
  for (const target of targets) {
    const binary = buildServer(["--target", target])
    const stage = join(output, target)
    mkdirSync(stage)
    copyFileSync(binary, join(stage, "waffle-relay"))
    copyFileSync(resolve(server, "../LICENSE"), join(stage, "LICENSE"))
    copyFileSync(licenses, join(stage, "dependency-licenses.txt"))
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
