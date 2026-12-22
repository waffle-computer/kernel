/** The same calls to a page in an engine, or to a kernel in this very process, which needs no browser. */
import { type Engine, openLab } from "../combined/browsers.ts"
import { auditFiles } from "../combined/audit.ts"
import { boot } from "../combined/check.ts"
import { sh } from "../combined/driver.ts"
import type { Mishap } from "./checked.ts"

export interface Target {
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  close(): Promise<void>
}
/** With the build for tests, unless `LAB_CORE` says otherwise. Empty, it is the TypeScript version that `LAB_FIVE` names. */
export async function openTarget(engine: string): Promise<Target> {
  process.env.LAB_CORE ??= "rust-checked"
  if (engine !== "bun") {
    const lab = await openLab(engine as Engine)
    await lab.call("boot", { host: { spread: "none" } })
    return lab
  }
  const host = await boot()
  const ops: Record<string, (...args: never[]) => unknown> = {
    sh: (script: string) => sh(host, script),
    arm: (steps: number, mishap: Mishap) => host.arm(steps, mishap),
    disarm: () => host.disarm(),
    audit: () => host.kernel.auditNow().concat(auditFiles(host.kernel, host.files)),
    counts: () => host.kernel.counts(),
    describe: () => host.describe(),
  }
  return { version: Bun.version, call: async (op, ...args) => ops[op]!(...(args as never[])) as never, close: async () => {} }
}
