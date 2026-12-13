import { afterEach, expect, jest, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { command } from "../scripts/native-oracle.ts"
import { processState } from "./fixtures/process-state.ts"

const roots: string[] = []
const pidFiles: string[] = []
const deadlineMs = 100
const zombie = "Z"
const hangCapMs = 2000
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "curl-native-command-"))
  roots.push(root)
  return root
}

function readRecordedPids(path: string): number[] {
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0)
}

function killIfAlive(pid: number): void {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error
  }
}

afterEach(() => {
  jest.useRealTimers()
  for (const file of pidFiles.splice(0)) {
    for (const pid of readRecordedPids(file)) killIfAlive(pid)
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function waitForPids(path: string) {
  // Fake timers freeze performance.now() and Bun.sleep() during startup.
  const intervalMs = 5
  for (let elapsed = 0; elapsed < hangCapMs; elapsed += intervalMs) {
    const text = existsSync(path) ? readFileSync(path, "utf8") : ""
    if (text.endsWith("\n")) return readRecordedPids(path)
    Bun.sleepSync(intervalMs)
  }
  return []
}

async function expectStopped(pid: number) {
  // Linux can close the last pipe before publishing the zombie state.
  const path = `/proc/${pid}/stat`
  const limit = performance.now() + hangCapMs
  let state = processState(path)
  while (state !== undefined && state !== zombie && performance.now() < limit) {
    await Bun.sleep(10)
    state = processState(path)
  }
  if (state === undefined || state === zombie) return
  killIfAlive(pid)
  throw new Error(`PID ${pid} still in state ${state} after deadline`)
}

test("deadline stops the shell and its child, not just the parent", async () => {
  const root = scratch()
  const pids = join(root, "pids")
  pidFiles.push(pids)
  // Keep a surviving sleep from holding the command's output pipes open.
  const script = 'sleep 60 >/dev/null 2>&1 & echo "$$ $!" > "$1"; wait'
  const signal = AbortSignal.timeout(5000)
  let result: Promise<string>
  let observed: number[]
  jest.useFakeTimers()
  try {
    result = command("/bin/sh", ["-c", script, "oracle-control", pids], root, signal, deadlineMs)
    observed = waitForPids(pids)
    jest.advanceTimersByTime(deadlineMs)
  } finally {
    jest.useRealTimers()
  }
  await expect(result).rejects.toThrow("deadline")
  expect(observed, "shell and child must report their PIDs before the deadline").toHaveLength(2)
  const checks = await Promise.allSettled(observed.map(expectStopped))
  const failures = checks.flatMap((check) =>
    check.status === "rejected" ? [String(check.reason)] : [],
  )
  expect(failures).toEqual([])
})

test("pre-aborted and actively aborted native commands stop", async () => {
  const root = scratch()
  const marker = join(root, "executed")
  expect(() => command("/usr/bin/touch", [marker], root, AbortSignal.abort())).toThrow()
  expect(existsSync(marker)).toBe(false)
  await expect(command("/usr/bin/sleep", ["60"], root, AbortSignal.timeout(30))).rejects.toThrow(
    "aborted",
  )
})
