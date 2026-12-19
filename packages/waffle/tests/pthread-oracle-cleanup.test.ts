import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runOwned, startOwned } from "../scripts/owned-command.ts"
import { oracleResult } from "./pthread-conformance/build.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const program = "posix-sem-unlink-7-1"

// Hold the real fixture between creation and unlink until the test releases the survivor.
const hold = `
#include <unistd.h>
unsigned __wrap_sleep(unsigned seconds) {
  while (access("resume", F_OK) != 0) usleep(1000);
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

async function waitForNames(paths: string[]) {
  const deadline = Date.now() + CHILD_LIMIT_MS
  while (!paths.every((path) => existsSync(path))) {
    if (Date.now() >= deadline) throw new Error("Semaphore fixtures did not start")
    await Bun.sleep(5)
  }
}

test.skipIf(process.platform !== "linux")(
  "cancelling a native semaphore oracle removes only its own name",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "semaphore-oracle-"))
    const cancel = new AbortController()
    const sibling = new AbortController()
    const copies: ReturnType<typeof launch>[] = []
    try {
      const source = join(import.meta.dir, "pthread-conformance/vendor/open-posix", program + ".c")
      writeFileSync(join(cwd, "hold.c"), hold)
      await runOwned(
        ["cc", "-pthread", "-DVERBOSE=0", source, "hold.c", "-Wl,--wrap=sleep", "-o", program],
        { cwd, timeoutMs: CHILD_LIMIT_MS },
      )
      const first = launch(cwd, cancel.signal)
      copies.push(first)
      const second = launch(cwd, sibling.signal)
      copies.push(second)
      await waitForNames([first.path, second.path])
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
    } finally {
      cancel.abort()
      sibling.abort()
      await Promise.all(copies.map(({ child }) => child.result))
      for (const copy of copies) rmSync(copy.path, { force: true })
      rmSync(cwd, { recursive: true, force: true })
    }
  },
  testCap(2),
)
