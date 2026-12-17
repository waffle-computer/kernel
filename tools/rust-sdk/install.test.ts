import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OWNED_CLEANUP_MS, startOwned } from "../../packages/waffle/scripts/owned-command.ts"
import { liveInGroup } from "../../packages/waffle/testing/browser-processes.ts"
import { untilObserved } from "../../packages/waffle/testing/page-wait.ts"
import { CHILD_LIMIT_MS, testCap } from "../../packages/waffle/tests/subprocess-caps.ts"
import { REPORT_MS } from "./caps.ts"
import { runReported } from "./install.ts"
import { LOG_TAIL_CHARS, logTail } from "./log-tail.ts"

/** Short enough to keep the test quick; the hung commands below never finish on their own. */
const CAP_MS = 1000
/** The longest a hung run can take: its cap, its report, then stopping it. */
const HUNG_TEST_MS = testCap(1, CAP_MS + REPORT_MS + OWNED_CLEANUP_MS)
const HUNG = "setInterval(() => {}, 1000)"
/** Only SIGKILL, which the owner sends after its grace for SIGTERM, ends this one. */
const STUBBORN = `process.on("SIGTERM", () => {}); ${HUNG}`
const SECRET = "hang-report-must-not-print-this"

type Options = Parameters<typeof runReported>[1]

function options(reports: string[], changes: Partial<Options> = {}): Options {
  return {
    cwd: process.cwd(),
    env: { ...process.env, WAFFLE_TEST_SECRET: SECRET },
    signal: new AbortController().signal,
    capMs: CAP_MS,
    report: (text) => void reports.push(text),
    ...changes,
  }
}

const bun = (source: string, ...args: string[]) => [process.execPath, "-e", source].concat(args)

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test(
  "a run past its cap lists what is still running before it is stopped",
  async () => {
    const reports: string[] = []
    await expect(runReported(bun(HUNG), options(reports))).rejects.toThrow(/stopped/)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toContain(`still running after ${CAP_MS} ms`)
    expect(reports[0]).not.toContain(SECRET)
    if (process.platform === "linux") expect(reports[0]).toContain(HUNG)
  },
  HUNG_TEST_MS,
)

const failures: Record<string, (pid: number) => Promise<number[]>> = {
  "a listing that fails": () => Promise.reject(new Error("no /proc")),
  "a listing that never settles": () => new Promise(() => {}),
}
for (const [name, listing] of Object.entries(failures)) {
  test(
    `${name} still reports the hang and stops a run that ignores SIGTERM`,
    async () => {
      const reports: string[] = []
      let leader = 0
      const list = (pid: number) => {
        leader = pid
        return listing(pid)
      }
      await expect(runReported(bun(STUBBORN), options(reports, { list }))).rejects.toThrow(
        /stopped/,
      )
      expect(reports).toHaveLength(1)
      expect(leader).toBeGreaterThan(0)
      expect(exists(leader)).toBe(false)
      expect(await liveInGroup(leader)).toEqual([])
    },
    HUNG_TEST_MS,
  )
}

test(
  "a report that throws still stops a run that ignores SIGTERM",
  async () => {
    let leader = 0
    const run = runReported(
      bun(STUBBORN),
      options([], {
        list: async (pid) => {
          leader = pid
          return [pid]
        },
        report: () => {
          throw new Error("log closed")
        },
      }),
    )
    await expect(run).rejects.toThrow(/stopped/)
    expect(leader).toBeGreaterThan(0)
    expect(exists(leader)).toBe(false)
  },
  HUNG_TEST_MS,
)

test(
  "a run that ends while it is being listed reports no hang",
  async () => {
    const reports: string[] = []
    const listed = Promise.withResolvers<number[]>()
    const list = (pid: number) => {
      process.kill(pid, "SIGKILL")
      return listed.promise
    }
    await expect(runReported(bun(HUNG), options(reports, { list }))).rejects.toThrow(/failed/)
    listed.reject(new Error("late"))
    // The sleep is the subject: it gives a late report time to print.
    await Bun.sleep(CAP_MS / 10)
    expect(reports).toEqual([])
  },
  HUNG_TEST_MS,
)

test(
  "a long listing keeps its end and names its bound",
  async () => {
    const reports: string[] = []
    const long = bun(HUNG, "x".repeat(LOG_TAIL_CHARS * 2))
    await expect(runReported(long, options(reports))).rejects.toThrow(/stopped/)
    expect(reports[0]).toContain(`[last ${LOG_TAIL_CHARS} of `)
    // The command and the listing are each bounded.
    expect(reports[0].length).toBeLessThan(LOG_TAIL_CHARS * 3)
  },
  HUNG_TEST_MS,
)

test("a log tail leaves short text alone", () => {
  expect(logTail("short")).toBe("short")
  expect(logTail("a" + "b".repeat(LOG_TAIL_CHARS))).toBe(
    `[last ${LOG_TAIL_CHARS} of ${LOG_TAIL_CHARS + 1} characters]\n${"b".repeat(LOG_TAIL_CHARS)}`,
  )
})

test(
  "a run inside its cap reports nothing",
  async () => {
    const reports: string[] = []
    const inside = options(reports, { capMs: CHILD_LIMIT_MS })
    await runReported(bun("0"), inside)
    await expect(runReported(bun("process.exit(3)"), inside)).rejects.toThrow(/failed \(3\)/)
    expect(reports).toEqual([])
  },
  testCap(2, CHILD_LIMIT_MS + REPORT_MS + OWNED_CLEANUP_MS),
)

test.skipIf(process.platform === "win32")(
  "stopping the nightly install stops rustup",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "waffle-nightly-"))
    const started = join(directory, "started")
    const terminated = join(directory, "terminated")
    const rustup = join(directory, "rustup")
    const stop = new AbortController()
    let installed: Promise<unknown> | undefined
    try {
      await writeFile(
        rustup,
        `#!/bin/sh
trap 'kill $!; echo "$1 $2" > "${terminated}"; exit 1' TERM
sleep 600 &
echo $$ > "${started}"
wait
`,
      )
      await chmod(rustup, 0o755)
      const install = startOwned([process.execPath, join(import.meta.dir, "install-nightly.ts")], {
        env: { ...process.env, PATH: `${directory}:${process.env.PATH}` },
        output: "pipe",
        signal: stop.signal,
        timeoutMs: CHILD_LIMIT_MS,
      })
      installed = install.result
      await untilObserved(async () => existsSync(started), "fake rustup start", CHILD_LIMIT_MS)
      // Only the installer gets the signal. The owner's own teardown of what is left is SIGKILL,
      // which the fake rustup's trap would not survive to record.
      process.kill(install.pid, "SIGTERM")
      const { exitCode, stopped } = await install.result
      expect(stopped).toBe(false)
      expect(exitCode).not.toBe(0)
      expect(await readFile(terminated, "utf8")).toBe("toolchain install\n")
    } finally {
      // A failed test may leave the installer running, and it runs the rustup in this directory.
      stop.abort()
      await Promise.allSettled([installed])
      await rm(directory, { recursive: true, force: true })
    }
  },
  testCap(1, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)
