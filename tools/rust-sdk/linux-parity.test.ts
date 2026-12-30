import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { runOwned, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { WASI_THREADS_TARGET } from "../wasi-libc-install.ts"
import { COMMAND_CAP_MS, MINUTE_MS, TEST_CAP_MS, testDeadline } from "./caps.ts"
import { withCommand } from "./command.ts"
import { expectedOnThisHost } from "./devpts.ts"
import { Profile } from "./link.ts"
import {
  POPEN_SHELL,
  RUST_PARITY_MODES,
  rustParityExpected,
  type RustParityMode,
  waffleParityExpected,
} from "./parity.ts"
import { commandBytes, fixture } from "./std.ts"

/** Prints the C parity fixtures' lines through the `libc` crate. */
const crate = join(import.meta.dir, "../../packages/waffle/tests/fixtures/linux-parity-rust")
const command = "/bin/linux-parity-rust"
const modes = Object.keys(RUST_PARITY_MODES) as RustParityMode[]
const decoder = new TextDecoder("utf-8", { ignoreBOM: true })

/** Native Linux is the oracle: the crate built for the host prints the C fixtures' lines. */
async function runNative(directory: string, signal: AbortSignal) {
  const target = join(directory, "native")
  await runOwned(["cargo", "build", "--locked", "--release"], {
    cwd: crate,
    env: { ...process.env, CARGO_TARGET_DIR: target },
    signal,
    timeoutMs: COMMAND_CAP_MS,
  })
  const actual = []
  for (const mode of modes) {
    const cwd = await mkdtemp(join(directory, `native-${mode}-`))
    const result = await startOwned([join(target, "release/linux-parity-rust"), mode], {
      cwd,
      env: process.env,
      signal,
      timeoutMs: MINUTE_MS,
      output: "pipe",
    }).result
    actual.push({ mode, ...result })
  }
  return actual
}

async function runWaffle(bytes: Uint8Array<ArrayBuffer>) {
  // The crate answers popen's `sh -c` itself under the shell alias.
  return withCommand(
    command,
    bytes,
    async (runtime) => {
      const actual = []
      for (const mode of modes) {
        const result = await runtime.run(command, [mode], { cwd: "/work", deadlineMs: MINUTE_MS })
        actual.push({
          mode,
          exit: result.exit,
          stopped: result.stopRequested !== undefined,
          truncated: result.stdout.truncated || result.stderr.truncated,
          stderr: decoder.decode(result.stderr.bytes),
          stdout: decoder.decode(result.stdout.bytes),
        })
      }
      return actual
    },
    [POPEN_SHELL],
  )
}

test.skipIf(process.platform !== "linux")(
  "Rust libc runs every C parity case on Linux and checks known Rust kernel differences",
  async () => {
    const deadline = testDeadline()
    const directory = await mkdtemp(join(tmpdir(), "waffle-linux-parity-rust-"))
    try {
      const native = await runNative(directory, deadline)
      const base = await fixture(directory, WASI_THREADS_TARGET, deadline)
      const bytes = await commandBytes({
        ...base,
        args: base.args.concat("--release"),
        cwd: crate,
        profile: Profile.Std,
      })
      const waffle = await runWaffle(bytes)
      expect(modes).toHaveLength(8)
      const expected = modes.map(waffleParityExpected)
      expect(waffle).toStrictEqual(expected.map(({ result }) => result))
      for (const { known } of expected) {
        if (known) console.warn(`Known Rust kernel difference in ${known}`)
      }
      expect(native).toStrictEqual(
        modes.map((mode) => ({
          mode,
          exitCode: 0,
          stopped: false,
          timedOut: false,
          stderr: "",
          stdout: expectedOnThisHost(rustParityExpected(mode)),
        })),
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  TEST_CAP_MS,
)
