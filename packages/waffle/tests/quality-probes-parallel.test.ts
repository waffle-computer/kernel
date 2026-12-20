import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { CommandCleanupError, OWNED_CLEANUP_MS, startOwned } from "../scripts/owned-command.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const harnessPath = resolve(import.meta.dir, "../tooling/quality-probes/harness.ts")
const linuxTest = process.platform === "linux" ? test : test.skip
const TEST_DRIVER_MARKER = "WAFFLE_PROBE_TEST_DRIVER"

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ESRCH") return false
    throw error
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1")
    const state = stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[0]
    return state !== "Z" && state !== "X"
  } catch {
    return false
  }
}

const inlinePidAlive = [
  "const pidAlive = (pid: number) => {",
  "  try { process.kill(pid, 0); } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }",
  "  try {",
  "    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');",
  "    const state = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0];",
  "    return state !== 'Z' && state !== 'X';",
  "  } catch { return false; }",
  "};",
].join("\n")

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "waffle-probe-parallel-"))
  let retain = false
  try {
    await run(dir)
  } catch (error) {
    if (error instanceof CommandCleanupError) {
      retain = true
      console.error(`Cleanup did not finish; retained temp dir: ${dir}`)
    }
    throw error
  } finally {
    if (!retain) rmSync(dir, { recursive: true, force: true })
  }
}

const GrandchildMode = {
  inherit: "inherit",
  ignoreTerm: "ignore-term",
  scrubbedEnv: "scrubbed-env",
  detachedInherit: "detached-inherit",
} as const
type GrandchildMode = (typeof GrandchildMode)[keyof typeof GrandchildMode]

const sleepBin = Bun.which("sleep") ?? "/usr/bin/sleep"

function grandchildSpawnSource(mode: GrandchildMode, termHandler: string): string {
  if (mode === GrandchildMode.scrubbedEnv) {
    return [
      `const child = Bun.spawn([${JSON.stringify(sleepBin)}, "60"], {`,
      '  env: { LANG: "C" },',
      '  stdin: "ignore",',
      '  stdout: "ignore",',
      '  stderr: "ignore",',
      "});",
    ].join("\n")
  }
  if (mode === GrandchildMode.detachedInherit) {
    return [
      `const child = Bun.spawn([${JSON.stringify(sleepBin)}, "30"], {`,
      "  detached: true,",
      '  stdin: "ignore",',
      '  stdout: "ignore",',
      '  stderr: "ignore",',
      "});",
    ].join("\n")
  }
  return [
    `const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(`${termHandler} setInterval(() => {}, 1000);`)}], {`,
    '  stdin: "ignore",',
    '  stdout: "ignore",',
    '  stderr: "ignore",',
    "});",
  ].join("\n")
}

function writeSlowSibling(
  scriptPath: string,
  pidFile: string,
  lateMarker: string,
  mode: GrandchildMode,
): void {
  const ignoreTerm = mode === GrandchildMode.ignoreTerm
  const termHandler = ignoreTerm ? 'process.on("SIGTERM", () => {});' : ""
  const spawnChild = grandchildSpawnSource(mode, termHandler)
  writeFileSync(
    scriptPath,
    [
      'import { writeFileSync } from "node:fs";',
      termHandler,
      spawnChild,
      `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ leader: process.pid, child: child.pid }));`,
      "await Bun.sleep(60_000);",
      `writeFileSync(${JSON.stringify(lateMarker)}, "escaped");`,
    ].join("\n"),
  )
}

function driverEnv(nestedOwner: boolean): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (nestedOwner) env.WAFFLE_OWNED_COMMAND = "outer"
  else delete env.WAFFLE_OWNED_COMMAND
  return env
}

async function runMismatchCase(nestedOwner: boolean, mode: GrandchildMode): Promise<void> {
  await withTempDir(async (dir) => {
    const slowScript = join(dir, "slow-sibling.ts")
    const fastScript = join(dir, "fast-mismatch.ts")
    const pidFile = join(dir, "pids.json")
    const lateMarker = join(dir, "late-marker.txt")
    const reportFile = join(dir, "report.json")
    const driverScript = join(dir, "driver.ts")

    writeSlowSibling(slowScript, pidFile, lateMarker, mode)
    writeFileSync(fastScript, 'console.error("actual diagnostic text"); process.exit(1);\n')
    writeFileSync(
      driverScript,
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        `import { mustFail, runGate, runParallelProbes } from ${JSON.stringify(harnessPath)};`,
        inlinePidAlive,
        "let caughtMessage = '';",
        "try {",
        "  await runParallelProbes([",
        `    (signal) => runGate([${JSON.stringify(slowScript)}], {}, signal),`,
        "    async (signal) => {",
        `      while (!existsSync(${JSON.stringify(pidFile)})) await Bun.sleep(10);`,
        `      await mustFail("fast diagnostic", [${JSON.stringify(fastScript)}], "missing-expected-text", {}, signal);`,
        "    },",
        "  ]);",
        "} catch (error) {",
        "  caughtMessage = error instanceof Error ? error.message : String(error);",
        "} finally {",
        `  const pids = JSON.parse(readFileSync(${JSON.stringify(pidFile)}, "utf8"));`,
        "  const aliveAtCleanup = { leader: pidAlive(pids.leader), child: pidAlive(pids.child) };",
        `  writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ caughtMessage, pids, aliveAtCleanup }));`,
        "}",
      ].join("\n"),
    )

    const ran = await startOwned([process.execPath, driverScript], {
      env: driverEnv(nestedOwner),
      marker: TEST_DRIVER_MARKER,
      output: "pipe",
      timeoutMs: CHILD_LIMIT_MS,
    }).result

    expect(ran.stopped).toBe(false)
    expect(ran.exitCode, ran.stderr).toBe(0)
    const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
      caughtMessage: string
      pids: { leader: number; child: number }
      aliveAtCleanup: { leader: boolean; child: boolean }
    }
    expect(report.caughtMessage).toContain("fast diagnostic")
    expect(report.caughtMessage).toContain("missing-expected-text")
    expect(report.aliveAtCleanup).toEqual({ leader: false, child: false })
    expect(pidAlive(report.pids.leader)).toBe(false)
    expect(pidAlive(report.pids.child)).toBe(false)
    expect(existsSync(lateMarker)).toBe(false)
  })
}

linuxTest(
  "a fast diagnostic mismatch drains and retires a detached live sibling and its grandchild before cleanup",
  () => runMismatchCase(false, GrandchildMode.inherit),
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)

linuxTest(
  "a fast diagnostic mismatch drains and retires a nested live sibling and its grandchild before cleanup",
  () => runMismatchCase(true, GrandchildMode.inherit),
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)

linuxTest(
  "a fast diagnostic mismatch under an outer owner drains and retires a scrubbed-env grandchild before cleanup",
  () => runMismatchCase(true, GrandchildMode.scrubbedEnv),
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)

linuxTest(
  "a fast diagnostic mismatch drains and retires a detached inherited-env grandchild before cleanup",
  () => runMismatchCase(false, GrandchildMode.detachedInherit),
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)

linuxTest(
  "a fast diagnostic mismatch under an outer owner drains and retires a detached inherited-env grandchild before cleanup",
  () => runMismatchCase(true, GrandchildMode.detachedInherit),
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)

linuxTest(
  "interrupting parallel probes drains and retires every live TERM-ignoring sibling before cleanup",
  async () => {
    await withTempDir(async (dir) => {
      const slowA = join(dir, "slow-a.ts")
      const slowB = join(dir, "slow-b.ts")
      const pidFileA = join(dir, "pids-a.json")
      const pidFileB = join(dir, "pids-b.json")
      const lateA = join(dir, "late-a.txt")
      const lateB = join(dir, "late-b.txt")
      const reportFile = join(dir, "report.json")
      const driverScript = join(dir, "driver.ts")

      writeSlowSibling(slowA, pidFileA, lateA, GrandchildMode.ignoreTerm)
      writeSlowSibling(slowB, pidFileB, lateB, GrandchildMode.ignoreTerm)
      writeFileSync(
        driverScript,
        [
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          `import { runGate, runParallelProbes, stopProbes } from ${JSON.stringify(harnessPath)};`,
          inlinePidAlive,
          "let caughtMessage = '';",
          "try {",
          "  await runParallelProbes([",
          `    (signal) => runGate([${JSON.stringify(slowA)}], {}, signal),`,
          `    (signal) => runGate([${JSON.stringify(slowB)}], {}, signal),`,
          "    async () => {",
          `      while (!existsSync(${JSON.stringify(pidFileA)}) || !existsSync(${JSON.stringify(pidFileB)})) await Bun.sleep(10);`,
          "      stopProbes();",
          "    },",
          "  ]);",
          "} catch (error) {",
          "  caughtMessage = error instanceof Error ? error.message : String(error);",
          "} finally {",
          `  const a = JSON.parse(readFileSync(${JSON.stringify(pidFileA)}, "utf8"));`,
          `  const b = JSON.parse(readFileSync(${JSON.stringify(pidFileB)}, "utf8"));`,
          "  const pids = [a.leader, a.child, b.leader, b.child];",
          "  const aliveAtCleanup = pids.map(pidAlive);",
          `  writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ caughtMessage, pids, aliveAtCleanup }));`,
          "}",
        ].join("\n"),
      )

      const ran = await startOwned([process.execPath, driverScript], {
        env: driverEnv(false),
        marker: TEST_DRIVER_MARKER,
        output: "pipe",
        timeoutMs: CHILD_LIMIT_MS,
      }).result

      expect(ran.stopped).toBe(false)
      expect(ran.exitCode, ran.stderr).toBe(0)
      const report = JSON.parse(readFileSync(reportFile, "utf8")) as {
        caughtMessage: string
        pids: number[]
        aliveAtCleanup: boolean[]
      }
      expect(report.caughtMessage).toContain("Quality probes interrupted")
      expect(report.aliveAtCleanup).toEqual([false, false, false, false])
      for (const pid of report.pids) expect(pidAlive(pid)).toBe(false)
      expect(existsSync(lateA)).toBe(false)
      expect(existsSync(lateB)).toBe(false)
    })
  },
  testCap(2, CHILD_LIMIT_MS + OWNED_CLEANUP_MS),
)
