/** A program whose call breaks down with the lock. It catches all that can be caught, and would then go on for good without another call. */
import { catching, MAKES } from "../../packages/waffle/tests/kernel/worker/catching.ts"
import type { SuspendHost } from "../../packages/waffle/kernel/worker/suspend-host.ts"
import { DASH, ENV, type ExitStatus, run } from "./driver.ts"

const PROGRAM = "/work/catching"
export async function brokenCall(host: SuspendHost): Promise<ExitStatus> {
  const { calls, files } = host
  const { mkdir } = calls
  await files.put(PROGRAM, catching(MAKES, true), 0o755)
  calls.mkdir = () => {
    calls.mkdir = mkdir
    files.begin()
    throw new TypeError("a fault")
  }
  return run(host, { argv: [DASH, "-c", `exec ${PROGRAM}`], env: ENV, cwd: "/work", stdout: () => {}, stderr: () => {} })
}
