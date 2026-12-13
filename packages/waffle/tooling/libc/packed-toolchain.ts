import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { programOptimizationEnvironment } from "../../../../tools/program-optimize.ts"
import { wasiBuildConfiguration } from "../../../../tools/program-build-tools.ts"
import { CommandCleanupError, startOwned } from "../../scripts/owned-command.ts"

const waffle = resolve(import.meta.dir, "../..")
const root = resolve(waffle, "../..")
const controller = new AbortController()
const { signal } = controller
// Keep the host SDK and compiler flags out of CMake's environment. Pass the SDK
// exclusively through the cache, including for nested compiler probes.
const environment = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  ...programOptimizationEnvironment,
}

export async function run(command: readonly string[], cwd: string, failure?: string) {
  const result = await startOwned(command, {
    cwd,
    env: environment,
    output: "pipe",
    signal,
    timeoutMs: 120_000,
  }).result
  const log = result.stdout + result.stderr
  assert(!result.stopped, `Stopped ${command.join(" ")}\n${log}`)
  if (failure) {
    assert.notEqual(result.exitCode, 0, log)
    assert(log.includes(failure), log)
    return log
  }
  assert.equal(result.exitCode, 0, `${command.join(" ")}\n${log}`)
  assert.doesNotMatch(log, /-Wunused-command-line-argument/)
  return log
}

export async function withPackedToolchain<T>(
  build: (directory: string, flags: string[], signal: AbortSignal) => Promise<T>,
) {
  const directory = mkdtempSync(
    join(process.env.WASI_LIBC_SCRATCH_ROOT ?? tmpdir(), "waffle-cmake-"),
  )
  const stop = () => controller.abort()
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
  for (const event of signals) process.on(event, stop)
  let retired = true
  try {
    const archive = join(directory, "runtime.tgz")
    await run([process.execPath, "pm", "pack", "--ignore-scripts", "--filename", archive], waffle)
    const file = "package/cmake/waffle-toolchain.cmake"
    await run(["tar", "-xzf", archive, file], directory)
    const { sdk } = wasiBuildConfiguration({ root, waffle })
    const flags = [
      "cmake",
      "-G",
      "Unix Makefiles",
      `-DCMAKE_TOOLCHAIN_FILE=${join(directory, file)}`,
      "-DCMAKE_POLICY_DEFAULT_CMP0137=NEW",
      `-DWAFFLE_SDK_PATH=${sdk}`,
    ]
    const result = await build(directory, flags, signal)
    signal.throwIfAborted()
    return result
  } catch (error) {
    retired = !(error instanceof CommandCleanupError)
    throw error
  } finally {
    for (const event of signals) process.off(event, stop)
    if (retired) rmSync(directory, { recursive: true, force: true })
  }
}
