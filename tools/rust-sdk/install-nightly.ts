import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { NIGHTLY_INSTALL_CAP_MS } from "./caps.ts"
import { withStopSignal } from "./stop-signal.ts"
import { RUST_NIGHTLY } from "./target.ts"

const command = ["rustup", "toolchain", "install", RUST_NIGHTLY].concat(
  ["--profile", "minimal"],
  ["--component", "rust-src,clippy"],
  "--no-self-update",
)
await withStopSignal((signal) => runOwned(command, { signal, timeoutMs: NIGHTLY_INSTALL_CAP_MS }))
