import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runOwned, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { describeProcesses, liveInGroup } from "../../packages/waffle/testing/browser-processes.ts"
import { root } from "./cache.ts"
import { CargoCap, SUITES_CAP_MS } from "./caps.ts"

const crate = "tools/rust-sdk/cargo-waffle"
const host = { cwd: root, env: { ...process.env, CARGO_TARGET_DIR: ".build/cargo-waffle" } }
const offline = ["--locked", "--offline"]
const suites = ["target", "mixed", "abi", "unix", "threads", "external"].map(
  (suite) => `tools/rust-sdk/${suite}.test.ts`,
)
/** Listing the stuck processes and stopping them, after a run's cap fires. */
const REPORT_MS = 30_000

export async function install(directory: string, signal?: AbortSignal) {
  await runOwned(["cargo", "install", "--path", crate, "--root", directory].concat(offline), {
    ...host,
    signal,
    timeoutMs: CargoCap.Install,
  })
  return join(directory, "bin/cargo-waffle")
}

/** Where a hang report goes, and how a run is capped. */
interface Reported {
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  capMs: number
  report?: (text: string) => void
}

/** What a hung run leaves in the log: the cap, and every process still running under it. */
async function describeHang(command: readonly string[], pid: number, capMs: number) {
  const pids = await liveInGroup(pid)
  const listing = await describeProcesses(pids.length ? pids : [pid])
  return `${command.join(" ")} still running after ${capMs} ms; stopping it. Processes:\n${listing}`
}

/**
 * Runs `command` under `capMs`. Past the cap, the processes still running under it are listed
 * before it is stopped, so a hang shows which child it was in, beside the output so far.
 */
export async function runReported(
  command: string[],
  { capMs, report = console.error, ...options }: Reported,
) {
  const hung = new AbortController()
  const running = startOwned(command, {
    ...options,
    signal: AbortSignal.any([options.signal, hung.signal]),
    timeoutMs: capMs + REPORT_MS,
  })
  const timer = setTimeout(() => {
    void describeHang(command, running.pid, capMs)
      .then(report)
      .finally(() => hung.abort())
  }, capMs)
  try {
    const { exitCode, stopped } = await running.result
    if (exitCode !== 0 || stopped)
      throw new Error(`${command[0]} failed (${exitCode}${stopped ? ", stopped" : ""})`)
  } finally {
    clearTimeout(timer)
  }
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
      { ...host, signal, timeoutMs: CargoCap.Test },
    )
    const executable = await install(directory, signal)
    // One Bun process runs every suite; each test's own cap names a hung test before this one.
    await runReported([process.execPath, "test"].concat(suites), {
      cwd: root,
      signal,
      env: { ...process.env, WAFFLE_TEST_HOST: executable },
      capMs: SUITES_CAP_MS,
    })
  } finally {
    process.off("SIGTERM", stop)
    process.off("SIGINT", stop)
    await rm(directory, { recursive: true, force: true })
  }
}
