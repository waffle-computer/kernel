/** A program whose call breaks down with the lock. It catches all that can be caught, and would then go on for good without another call. */
import { catching, STARTS } from "../../packages/waffle/tests/kernel/worker/catching.ts"
import type { SuspendHost } from "../../packages/waffle/kernel/worker/suspend-host.ts"
import { DASH, ENV, type ExitStatus, run } from "./driver.ts"

const PROGRAM = "/work/catching"
export async function brokenCall(host: SuspendHost): Promise<ExitStatus> {
  const { calls, files } = host
  // TypeScript answers this call on every core.
  const { spawn } = calls
  await files.put(PROGRAM, catching(STARTS, true), 0o755)
  calls.spawn = () => {
    calls.spawn = spawn
    files.begin()
    throw new TypeError("a fault")
  }
  return run(host, { argv: [DASH, "-c", `exec ${PROGRAM}`], env: ENV, cwd: "/work", stdout: () => {}, stderr: () => {} })
}
