/** The same calls to a page in an engine, or to a kernel in this very process, which needs no browser. */
import { type Engine, openLab } from "../browsers.ts"
import { auditFiles } from "../audit.ts"
import { boot } from "../check.ts"
import { sh } from "../driver.ts"
import { arm, disarm } from "./checked.ts"
import type { Mishap } from "./mishap.ts"

export interface Target {
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  close(): Promise<void>
}
/** `stepped`: `arm` can stop a call at any store. */
export async function openTarget(engine: string, stepped: boolean): Promise<Target> {
  if (engine !== "bun") {
    const lab = await openLab(engine as Engine)
    await lab.call("boot", { host: { spread: "none", stepped } })
    return lab
  }
  const host = await boot(undefined, { stepped })
  const ops: Record<string, (...args: never[]) => unknown> = {
    sh: (script: string) => sh(host, script),
    arm: (steps: number, mishap: Mishap) => arm(host.kernel.words, host.kernel.worker, steps, mishap),
    disarm,
    audit: () => host.kernel.auditNow().concat(auditFiles(host.kernel, host.files)),
    counts: () => host.kernel.counts(),
    describe: () => host.describe(),
  }
  return { version: Bun.version, call: async (op, ...args) => ops[op]!(...(args as never[])) as never, close: async () => {} }
}
