import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { StdinBackpressureResult } from "./fixtures/stdin-backpressure-run.ts"

const PIPE_BYTES = 65_536
const PIPE_BUF = 4096
const OUTPUT = 1 << 20
/** A hang cap: the child is killed, because a livelocked host loop runs no timer of its own. */
const KILL_MS = 60_000

async function run(size: number, deadlineMs?: number): Promise<StdinBackpressureResult> {
  const script = join(import.meta.dir, "fixtures/stdin-backpressure-run.ts")
  const child = Bun.spawn(
    [process.execPath, script, String(size)].concat(deadlineMs ? [String(deadlineMs)] : []),
    { stdout: "pipe", stderr: "inherit", timeout: KILL_MS, killSignal: "SIGKILL" },
  )
  const output = await new Response(child.stdout).text()
  expect({ size, code: await child.exited }).toEqual({ size, code: 0 })
  return JSON.parse(output) as StdinBackpressureResult
}

/** The deadline starts at the launch, so one a slow start used up is tried again, twice as long. */
async function runPastOutput(size: number): Promise<StdinBackpressureResult> {
  for (let deadlineMs = 2_000; ; deadlineMs *= 2) {
    const result = await run(size, deadlineMs)
    if (result.stdout === OUTPUT || deadlineMs > KILL_MS / 4) return result
  }
}

describe("a command that fills its stdout before it reads the rest of its stdin", () => {
  // The last piece is at most PIPE_BUF bytes in all but two, and meets a pipe with ten bytes free.
  test.each([
    PIPE_BYTES,
    PIPE_BYTES + 1,
    69_622,
    PIPE_BYTES + PIPE_BUF,
    PIPE_BYTES + PIPE_BUF + 1,
    135_168,
    200_000,
  ])(
    "gets all of %i bytes",
    async (size) => {
      const { exit, stdout } = await run(size)
      expect(exit).toMatchObject({ kind: "exited", code: size % 251 })
      expect(stdout).toBe(OUTPUT)
    },
    2 * KILL_MS,
  )

  test(
    "still meets its deadline when it never reads the rest",
    async () => {
      const { exit, stopRequested, stdout } = await runPastOutput(PIPE_BYTES + PIPE_BUF)
      expect(stopRequested).toBe("deadline")
      expect(exit).not.toMatchObject({ kind: "exited" })
      expect(stdout).toBe(OUTPUT)
    },
    2 * KILL_MS,
  )
})
