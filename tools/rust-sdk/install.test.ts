import { expect, test } from "bun:test"
import { SUBPROCESS_TEST_MS } from "../../packages/waffle/tests/subprocess-caps.ts"
import { runReported } from "./install.ts"

/** Short enough to keep the test quick; the hung command below never finishes on its own. */
const CAP_MS = 1000
const HUNG = "setInterval(() => {}, 1000)"

function options(reports: string[]) {
  return {
    cwd: process.cwd(),
    env: process.env,
    signal: new AbortController().signal,
    capMs: CAP_MS,
    report: (text: string) => void reports.push(text),
  }
}

test(
  "a run past its cap lists what is still running before it is stopped",
  async () => {
    const reports: string[] = []
    const run = runReported([process.execPath, "-e", HUNG], options(reports))
    await expect(run).rejects.toThrow(/stopped/)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain(`still running after ${CAP_MS} ms`)
    if (process.platform === "linux") expect(reports[0]).toContain(HUNG)
  },
  SUBPROCESS_TEST_MS,
)

test(
  "a run inside its cap reports nothing",
  async () => {
    const reports: string[] = []
    await runReported([process.execPath, "-e", ""], { ...options(reports), capMs: SUBPROCESS_TEST_MS })
    await expect(
      runReported([process.execPath, "-e", "process.exit(3)"], {
        ...options(reports),
        capMs: SUBPROCESS_TEST_MS,
      }),
    ).rejects.toThrow(/failed \(3\)/)
    expect(reports).toEqual([])
  },
  SUBPROCESS_TEST_MS * 2,
)
