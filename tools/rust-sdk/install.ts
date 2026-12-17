import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { root } from "./cache.ts"

const crate = "tools/rust-sdk/cargo-waffle"
const host = { cwd: root, env: { ...process.env, CARGO_TARGET_DIR: ".build/cargo-waffle" } }
const offline = ["--locked", "--offline"]
export async function install(directory: string, signal?: AbortSignal) {
  await runOwned(["cargo", "install", "--path", crate, "--root", directory].concat(offline), {
    ...host,
    signal,
  })
  return join(directory, "bin/cargo-waffle")
}

if (import.meta.main) {
  const directory = await mkdtemp(join(tmpdir(), "waffle-host-"))
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  try {
    const signal = controller.signal
    await runOwned(
      ["cargo", "test", "--manifest-path", join(crate, "Cargo.toml")].concat(offline),
      { ...host, signal },
    )
    const executable = await install(directory, signal)
    const files = ["target", "mixed", "abi", "unix", "threads", "external", "linux-parity"].map(
      (suite) => `tools/rust-sdk/${suite}.test.ts`,
    )
    await runOwned([process.execPath, "test"].concat(files), {
      cwd: root,
      signal,
      env: { ...process.env, WAFFLE_TEST_HOST: executable },
      timeoutMs: 3_600_000,
    })
  } finally {
    process.off("SIGTERM", stop)
    process.off("SIGINT", stop)
    await rm(directory, { recursive: true, force: true })
  }
}
