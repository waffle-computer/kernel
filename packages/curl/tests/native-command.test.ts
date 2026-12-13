import { afterEach, expect, jest, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { command } from "../scripts/native-oracle.ts"
import { processState } from "./fixtures/process-state.ts"

const roots: string[] = []
const deadlineMs = 100
const zombie = "Z"
const hangCapMs = 2000
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "curl-native-command-"))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function waitForPids(path: string) {
  // Fake timers freeze performance.now() and Bun.sleep() during startup.
  const intervalMs = 5
  for (let elapsed = 0; elapsed < hangCapMs; elapsed += intervalMs) {
    const text = existsSync(path) ? readFileSync(path, "utf8") : ""
    if (text.endsWith("\n")) return text.trim().split(" ")
    Bun.sleepSync(intervalMs)
  }
  return []
}

async function expectStopped(pid: string) {
  // Linux can close the last pipe before publishing the zombie state.
  const path = `/proc/${pid}/stat`
  const limit = performance.now() + hangCapMs
  let state = processState(path)
  while (state !== undefined && state !== zombie && performance.now() < limit) {
    await Bun.sleep(10)
    state = processState(path)
  }
  if (state === undefined || state === zombie) return
  process.kill(Number(pid), "SIGKILL")
  throw new Error(`PID ${pid} still in state ${state} after deadline`)
}

test("deadline stops the shell and its child, not just the parent", async () => {
  const root = scratch()
  const pids = join(root, "pids")
  // Keep a surviving sleep from holding the command's output pipes open.
  const script = 'sleep 60 >/dev/null 2>&1 & echo "$$ $!" > "$1"; wait'
  const signal = AbortSignal.timeout(5000)
  let observed: string[]
  jest.useFakeTimers()
  try {
    const result = command(
      "/bin/sh",
      ["-c", script, "oracle-control", pids],
      root,
      signal,
      deadlineMs,
    )
    observed = waitForPids(pids)
    jest.advanceTimersByTime(deadlineMs)
    await expect(result).rejects.toThrow("deadline")
  } finally {
    jest.useRealTimers()
  }
  expect(observed, "shell and child must report their PIDs before the deadline").toHaveLength(2)
  await Promise.all(observed.map(expectStopped))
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
