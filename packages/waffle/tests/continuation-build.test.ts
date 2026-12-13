import { test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve, join } from "node:path"
import { verifyLibcFixtureStartup } from "../../../tools/wasi-command-startup-inventory.ts"
import { runOwned } from "../scripts/owned-command.ts"
import {
  buildContinuationFixtures,
  continuationCachedArtifacts,
  prepareContinuations,
  verifyNativeContinuations,
} from "./continuation-fork-tooling.ts"

const output = process.env.WAFFLE_BUILD_CONTINUATION_FIXTURES

test.skipIf(!output)(
  "prepare private continuation fixtures after native and startup checks",
  async () => {
    const sdk = process.env.WASI_SDK_PATH
    const sysroot = process.env.WASI_SYSROOT
    if (!sdk || !sysroot) throw new Error("Missing WASI SDK or sysroot")
    const root = mkdtempSync(join(tmpdir(), "continuation-build-"))
    const repo = resolve(import.meta.dir, "..")
    const run = async (command: string[]) => {
      console.info(JSON.stringify(command))
      await runOwned(command, { cwd: root })
    }
    try {
      await buildContinuationFixtures({ run, sdk, repo, root }, sysroot)
      verifyLibcFixtureStartup(root, continuationCachedArtifacts)
      await verifyNativeContinuations({ root, fixtures: root })
      mkdirSync(output!)
      await prepareContinuations(root, output!)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  300_000,
)
