import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CommandCleanupError,
  OWNED_CLEANUP_MS,
  runOwned,
  startOwned,
} from "../scripts/owned-command.ts"
import { oracleResult } from "./pthread-conformance/build.ts"
import { parseRunnerArgs } from "./pthread-conformance/runner.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const program = "posix-sem-unlink-7-1"

// Hold the real fixture between creation and unlink until the test releases the survivor.
const hold = `
#include <unistd.h>
unsigned __wrap_sleep(unsigned seconds) {
  // If the driver disappears, return to the fixture so it can unlink its name.
  pid_t parent = getppid();
  for (int i = 0; i < ${CHILD_LIMIT_MS}; ++i) {
    if (getppid() != parent || access("resume", F_OK) == 0) break;
    usleep(1000);
  }
  return 0;
}
`

function launch(cwd: string, signal: AbortSignal) {
  const child = startOwned([join(cwd, program), "run"], {
    cwd,
    signal,
    output: "pipe",
    timeoutMs: CHILD_LIMIT_MS,
  })
  return { child, path: `/dev/shm/sem.sem_unlink_7_1_${child.pid}` }
}

async function waitForNames(paths: string[], signal: AbortSignal) {
  const deadline = Date.now() + CHILD_LIMIT_MS
  while (!paths.every((path) => existsSync(path))) {
    signal.throwIfAborted()
    if (Date.now() >= deadline) throw new Error("Semaphore fixtures did not start")
    await Bun.sleep(5)
  }
}

async function retireCopy({ child, path }: ReturnType<typeof launch>) {
  await child.result
  rmSync(path, { force: true })
}

async function retireCopies(copies: ReturnType<typeof launch>[], cwd: string, errors: unknown[]) {
  const retired = await Promise.allSettled(copies.map(retireCopy))
  const failures = retired.filter((result) => result.status === "rejected")
  if (!failures.length && !errors.some((error) => error instanceof CommandCleanupError))
    rmSync(cwd, { recursive: true, force: true })
  for (const failure of failures) errors.push(failure.reason)
}

test.skipIf(process.platform !== "linux")(
  "cancelling a native semaphore oracle removes only its own name",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "semaphore-oracle-"))
    const cancel = new AbortController()
    const sibling = new AbortController()
    const copies: ReturnType<typeof launch>[] = []
    const stop = () => {
      cancel.abort()
      sibling.abort()
    }
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const
    for (const signal of signals) process.on(signal, stop)
    const errors: unknown[] = []
    try {
      const source = join(import.meta.dir, "pthread-conformance/vendor/open-posix", program + ".c")
      writeFileSync(join(cwd, "hold.c"), hold)
      await runOwned(
        ["cc", "-pthread", "-DVERBOSE=0", source, "hold.c", "-Wl,--wrap=sleep", "-o", program],
        { cwd, timeoutMs: CHILD_LIMIT_MS, signal: sibling.signal },
      )
      const first = launch(cwd, cancel.signal)
      copies.push(first)
      const second = launch(cwd, sibling.signal)
      copies.push(second)
      await waitForNames([first.path, second.path], sibling.signal)
      cancel.abort()
      expect((await oracleResult(program, first.child)).stopped).toBe(true)
      expect(existsSync(first.path)).toBe(false)
      expect(existsSync(second.path)).toBe(true)
      writeFileSync(join(cwd, "resume"), "")
      expect(await oracleResult(program, second.child)).toMatchObject({
        exitCode: 0,
        stopped: false,
      })
      expect(existsSync(second.path)).toBe(false)
    } catch (error) {
      errors.push(error)
    }
    try {
      stop()
      await retireCopies(copies, cwd, errors)
    } catch (error) {
      errors.push(error)
    } finally {
      for (const signal of signals) process.off(signal, stop)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, "Semaphore oracle cleanup failed")
  },
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)

test("pthread runner CLI parses default, --bun and sharded engine selections", () => {
  expect(parseRunnerArgs([])).toEqual({
    runBun: true,
    browserEngines: ["chromium", "firefox", "webkit"],
  })
  expect(parseRunnerArgs(["--bun"])).toEqual({
    runBun: true,
    browserEngines: [],
  })
  expect(parseRunnerArgs(["--no-bun", "--engines", "chromium,firefox"])).toEqual({
    runBun: false,
    browserEngines: ["chromium", "firefox"],
  })
  expect(parseRunnerArgs(["--engines=webkit"])).toEqual({
    runBun: true,
    browserEngines: ["webkit"],
  })
  for (const invalid of [
    ["--bun", "--no-bun"],
    ["--bun", "--engines", "webkit"],
    ["--engines"],
    ["--engines", ""],
    ["--engines", "webkit,webkit"],
    ["--engines", "safari"],
    ["--engines", "webkit", "--engines", "firefox"],
    ["--unknown"],
  ]) {
    expect(() => parseRunnerArgs(invalid), invalid.join(" ")).toThrow(/usage:/)
  }
})
