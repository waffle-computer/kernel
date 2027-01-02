import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runOwned, startOwned, within } from "../../packages/waffle/scripts/owned-command.ts"
import { describeProcesses, liveInGroup } from "../../packages/waffle/testing/browser-processes.ts"
import { root } from "./cache.ts"
import { CargoCap, DESCRIBE_CAP_MS, LIST_CAP_MS, REPORT_MS, SUITES_CAP_MS } from "./caps.ts"
import { logTail } from "./log-tail.ts"
import { withStopSignal } from "./stop-signal.ts"

const crate = "tools/rust-sdk/cargo-waffle"
const host = { cwd: root, env: { ...process.env, CARGO_TARGET_DIR: ".build/cargo-waffle" } }
const offline = ["--locked", "--offline"]
/** The suites `test:rust-sdk` runs. */
export const RUST_SDK_SUITES = [
  "target",
  "library",
  "mixed",
  "cpp",
  "abi",
  "standard",
  "calls",
  "locks",
  "external",
  "inspect",
  "linux-parity",
  "ports",
  "getrandom",
  "dependencies",
  "tempfile",
  "mio",
  "tokio",
  "unix-crates",
  "pager",
  "package",
].map((suite) => `tools/rust-sdk/${suite}.test.ts`)

export async function install(directory: string, signal: AbortSignal) {
  await runOwned(["cargo", "install", "--path", crate, "--root", directory].concat(offline), {
    ...host,
    signal,
    timeoutMs: CargoCap.Install,
  })
  return join(directory, "bin/cargo-waffle")
}

/** How a run is capped, and where its hang report goes. */
interface Reported {
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  capMs: number
  report?: (text: string) => void
  /** Finds the processes still running under a command's PID. */
  list?: (pid: number) => Promise<number[]>
}

async function listRunning(pid: number, list: (pid: number) => Promise<number[]>) {
  const pids = await within(list(pid), LIST_CAP_MS)
  if (!pids) return `finding them took over ${LIST_CAP_MS} ms; the leader is PID ${pid}`
  const running = pids.length ? pids : [pid]
  return logTail(await describeProcesses(running, { deadlineMs: DESCRIBE_CAP_MS }))
}

/**
 * What a hung run leaves in the log: the cap, and every process still running under it. Never
 * rejects, since stopping the run waits for it.
 */
async function describeHang(command: string, capMs: number, listing: Promise<string>) {
  const processes = await listing.catch((error) => `cannot list them: ${error}`)
  return `${logTail(command)} still running after ${capMs} ms; stopping it. Processes:\n${processes}`
}

/**
 * Runs `command` under `capMs`. Past the cap, the processes still running under it are listed,
 * then it is stopped, so a hang shows which child it was in, beside the output so far.
 */
export async function runReported(
  command: string[],
  { capMs, report = console.error, list = liveInGroup, ...options }: Reported,
) {
  const hung = new AbortController()
  const running = startOwned(command, {
    ...options,
    signal: AbortSignal.any([options.signal, hung.signal]),
    timeoutMs: capMs + REPORT_MS,
  })
  let settled = false
  const stopHung = async () => {
    const text = await describeHang(command.join(" "), capMs, listRunning(running.pid, list))
    if (settled) return
    hung.abort()
    try {
      report(text)
    } catch {
      // Nowhere is left to say it, and a rejection here would exit before the run is stopped.
    }
  }
  const timer = setTimeout(() => void stopHung(), capMs)
  try {
    const { exitCode, stopped } = await running.result
    if (exitCode !== 0 || stopped)
      throw new Error(`${command[0]} failed (${exitCode}${stopped ? ", stopped" : ""})`)
  } finally {
    settled = true
    clearTimeout(timer)
  }
}

async function testRustSdk(signal: AbortSignal) {
  const directory = await mkdtemp(join(tmpdir(), "waffle-host-"))
  try {
    await runOwned(
      ["cargo", "test", "--manifest-path", join(crate, "Cargo.toml")].concat(offline),
      { ...host, signal, timeoutMs: CargoCap.Test },
    )
    const executable = await install(directory, signal)
    // One Bun process runs every suite; each test's own cap names a hung test before this one.
    const suiteEnv: NodeJS.ProcessEnv = { ...process.env, WAFFLE_TEST_HOST: executable }
    if (suiteEnv.NO_COLOR === undefined && suiteEnv.FORCE_COLOR === undefined)
      suiteEnv.NO_COLOR = "1"
    await runReported([process.execPath, "test", "--parallel=2"].concat(RUST_SDK_SUITES), {
      cwd: root,
      signal,
      env: suiteEnv,
      capMs: SUITES_CAP_MS,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

if (import.meta.main) await withStopSignal(testRustSdk)
