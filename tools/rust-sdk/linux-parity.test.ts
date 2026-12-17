import { withCommand } from "./command.ts"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { runOwned, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import {
  RUST_PARITY_MODES,
  rustParityExpected,
  type RustParityMode,
} from "../../packages/waffle/tests/linux-parity-libc-build.ts"
import { WASI_THREADS_TARGET } from "../wasi-libc-install.ts"
import { Profile } from "./link.ts"
import { commandBytes, fixture } from "./std.ts"

/** Prints the C parity fixtures' lines through the `libc` crate. */
const crate = join(import.meta.dir, "../../packages/waffle/tests/fixtures/linux-parity-rust")
const command = "/bin/linux-parity-rust"
const modes = Object.keys(RUST_PARITY_MODES) as RustParityMode[]
const decoder = new TextDecoder()

/** Native Linux is the oracle: the crate built for the host prints the C fixtures' lines. */
async function checkNative(directory: string) {
  const target = join(directory, "native")
  await runOwned(["cargo", "build", "--locked", "--release"], {
    cwd: crate,
    env: { ...process.env, CARGO_TARGET_DIR: target },
  })
  for (const mode of modes) {
    const cwd = await mkdtemp(join(directory, `native-${mode}-`))
    const result = await startOwned([join(target, "release/linux-parity-rust"), mode], {
      cwd,
      env: process.env,
      timeoutMs: 120_000,
      output: "pipe",
    }).result
    expect(result.stderr).toBe("")
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe(rustParityExpected(mode))
  }
}

async function checkWaffle(bytes: Uint8Array<ArrayBuffer>) {
  await withCommand(command, bytes, async (runtime) => {
    for (const mode of modes) {
      const result = await runtime.run(command, [mode], { cwd: "/work", deadlineMs: 120_000 })
      expect(decoder.decode(result.stderr.bytes)).toBe("")
      expect(result.exit).toMatchObject({ kind: "exited", code: 0 })
      expect(decoder.decode(result.stdout.bytes)).toBe(rustParityExpected(mode))
    }
  })
}

test.skipIf(process.platform !== "linux")(
  "Rust libc matches native Linux on the C parity fixtures' cases",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "waffle-linux-parity-rust-"))
    try {
      await checkNative(directory)
      const base = await fixture(directory, WASI_THREADS_TARGET)
      const bytes = await commandBytes({
        ...base,
        args: base.args.concat("--release"),
        cwd: crate,
        profile: Profile.Std,
      })
      await checkWaffle(bytes)
      // The browser engines run the same command through the Linux-parity browser runner.
      const saved = process.env.WAFFLE_RUST_PARITY_SAVE
      if (saved) await writeFile(saved, bytes)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  1_200_000,
)
