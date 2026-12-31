// The last step of `installRustSdk`, run from the unpacked SDK: puts its compiled driver in `bin`.
import { copyFile, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { root } from "./cache.ts"
import { CargoCap } from "./caps.ts"
import { cleanEnvironment } from "./environment.ts"
import { hasNightly, installNightly } from "./install-nightly.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"

const OFFLINE = "--offline"
const driver = "bin/cargo-waffle"

async function buildDriver(signal: AbortSignal) {
  if (!(await hasNightly(signal))) {
    if (process.argv.includes(OFFLINE))
      throw new Error(
        `Missing ${RUST_NIGHTLY} with rust-src and clippy. Install the SDK online once.`,
      )
    await installNightly(signal)
  }
  const scratch = join(root, ".build/cargo-waffle")
  // The consumer's own Cargo settings may name another target or toolchain.
  const command = ["rustup", "run", RUST_NIGHTLY, "cargo", "install", "--locked", OFFLINE].concat(
    ["--target", "host-tuple"],
    // Ties the driver to the SDK around it, whatever WAFFLE_SDK_ROOT names.
    ["--features", "packaged"],
    ["--path", join(root, "tools/rust-sdk/cargo-waffle"), "--root", scratch],
  )
  await runOwned(command, {
    cwd: root,
    env: { ...cleanEnvironment(), CARGO_TARGET_DIR: join(scratch, "target") },
    signal,
    timeoutMs: CargoCap.Install,
  })
  await mkdir(join(root, "bin"), { recursive: true })
  await copyFile(join(scratch, driver), join(root, driver))
  await rm(scratch, { recursive: true })
}

await withStopSignal(buildDriver)
