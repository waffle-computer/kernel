import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { defaultSteps, runQualitySteps, type QualityStep } from "../scripts/quality.ts"
import { CHILD_LIMIT_MS, testCap } from "./subprocess-caps.ts"

const cwd = resolve(import.meta.dir, "..")
const source = defaultSteps.find((step) => step.gate === "check:source")!
const Mode = { complete: "completion", cancel: "cancellation", timeout: "timeout" } as const
type Mode = (typeof Mode)[keyof typeof Mode]

function expectGone(pid: number): void {
  expect(pid).toBeGreaterThan(1)
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }))
}

async function waitForLeaf(path: string, mode: Mode, stop: AbortController): Promise<void> {
  const end = Date.now() + CHILD_LIMIT_MS
  while (Date.now() < end) {
    if (existsSync(path) && readFileSync(path, "utf8").trim()) {
      if (mode === Mode.cancel) stop.abort()
      return
    }
    await Bun.sleep(10)
  }
  throw new Error("Source step did not start its child")
}

// Keep the real source gate's ownership settings. The normal run audits both recorders
// and both grandchild fixtures. For forced stops, leave a TERM-ignoring writer active.
function sourceCommand(mode: Mode): string[] {
  if (mode === Mode.complete)
    return [
      process.execPath,
      "test",
      "scripts/quality.test.ts",
      "-t",
      "hanging standards|TERM-ignoring grandchild",
    ]
  const owned = resolve(cwd, "scripts/owned-command.ts")
  const script = `
    import { startOwned } from ${JSON.stringify(owned)}
    await startOwned(["sh", "-c", 'trap "" TERM; echo $$ > "$WAFFLE_QUALITY_PID_LOG"; exec sleep 60'], {
      timeoutMs: ${CHILD_LIMIT_MS}
    }).result
  `
  return [process.execPath, "-e", script]
}

async function checkRetirement(mode: Mode, scratch: string): Promise<void> {
  const log = join(scratch, "pids")
  const stop = new AbortController()
  let expired = false
  const deadline: QualityStep["deadline"] = {
    timeoutStartsAfter: mode === Mode.complete ? undefined : waitForLeaf(log, mode, stop),
    timeoutMs: mode === Mode.timeout ? 100 : testCap(3),
    onDeadline: () => {
      expired = true
    },
  }
  const result = await runQualitySteps({
    cwd,
    env: { ...process.env, STANDARDS_REPORT_DIR: "", TMPDIR: scratch, WAFFLE_QUALITY_PID_LOG: log },
    steps: [{ ...source, command: sourceCommand(mode), deadline }],
    signal: stop.signal,
  })
  expect(result).toBe(mode === Mode.complete ? 0 : 1)
  expect(expired).toBe(mode === Mode.timeout)
  expect(stop.signal.aborted).toBe(mode === Mode.cancel)
  const pids = readFileSync(log, "utf8").trim().split("\n").map(Number)
  expect(pids).toHaveLength(mode === Mode.complete ? 4 : 1)
  for (const pid of pids) expectGone(pid)
  expect(readdirSync(scratch)).toEqual(["pids"])
}

for (const mode of Object.values(Mode)) {
  test(
    `the source step retires its descendants on ${mode}`,
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), "waffle-quality-owner-"))
      try {
        await checkRetirement(mode, scratch)
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    },
    testCap(5),
  )
}
