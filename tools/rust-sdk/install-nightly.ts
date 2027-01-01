import { runOwned, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { NIGHTLY_INSTALL_CAP_MS, PROBE_CAP_MS } from "./caps.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"

const components = ["rust-src", "clippy"]

/** Asks rustup, which would download a missing toolchain to answer unless told not to. */
export async function hasNightly(signal: AbortSignal) {
  const command = ["rustup", "component", "list", "--installed", "--toolchain", RUST_NIGHTLY]
  const { exitCode, stdout } = await startOwned(command, {
    env: { ...process.env, RUSTUP_AUTO_INSTALL: "0" },
    output: "pipe",
    signal,
    timeoutMs: PROBE_CAP_MS,
  }).result
  signal.throwIfAborted()
  // rustup adds the host to the names of components that depend on it.
  const installed = stdout.split("\n")
  return (
    exitCode === 0 && components.every((name) => installed.some((line) => line.startsWith(name)))
  )
}

export async function installNightly(signal: AbortSignal) {
  const command = ["rustup", "toolchain", "install", RUST_NIGHTLY].concat(
    ["--profile", "minimal"],
    ["--component", components.join(",")],
    "--no-self-update",
  )
  await runOwned(command, { signal, timeoutMs: NIGHTLY_INSTALL_CAP_MS })
}

if (import.meta.main) await withStopSignal(installNightly)
