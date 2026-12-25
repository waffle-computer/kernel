/** Programs whose call breaks down with the lock. */
import { catching, FRESH, MAKES } from "../../packages/waffle/tests/kernel/worker/catching.ts"
import type { SuspendHost } from "../../packages/waffle/kernel/worker/suspend-host.ts"
import { DASH, ENV, type ExitStatus, run } from "./driver.ts"

/** From now on, a call in this Worker that makes a directory with this name at the end of its path breaks down. */
export function breakMaking({ calls, files }: SuspendHost, name: string): void {
  const { mkdir } = calls
  calls.mkdir = (p, dirfd, path, mode) => {
    if (!path.endsWith(name)) return mkdir.call(calls, p, dirfd, path, mode)
    files.begin()
    throw new TypeError("a fault")
  }
}
const PROGRAM = "/work/catching"
/** The program catches all that can be caught, and would then go on for good without another call. */
export async function brokenCall(host: SuspendHost): Promise<ExitStatus> {
  await host.files.put(PROGRAM, catching(MAKES, true), 0o755)
  breakMaking(host, FRESH)
  return run(host, { argv: [DASH, "-c", `exec ${PROGRAM}`], env: ENV, cwd: "/work", stdout: () => {}, stderr: () => {} })
}
