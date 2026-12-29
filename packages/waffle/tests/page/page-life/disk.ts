/** What the page still counts when a case ends, and what fits after a silent disk is replaced. */
import { finishRuntime, sh } from "../../kernel/page/api/life/in-page.ts"
import { inVolume, reserved, until, withRuntime } from "../../kernel/page/api/life/tools.ts"
import { atMost } from "../../kernel/page/api/observe/limits.ts"

/** Enough for either runtime and its threaded program, but not both. */
const BUDGET = 640 * 1024 * 1024

async function bytesLeft(): Promise<number> {
  await until(() => reserved() === 0)
  return reserved()
}

const diskChecks = {
  async afterCase(): Promise<number> {
    await finishRuntime()
    return bytesLeft()
  },
  async threaded(name: string): Promise<readonly unknown[]> {
    const options = inVolume(name, { sharedMemory: atMost(BUDGET) })
    const said = await withRuntime(options, (runtime) => sh(runtime, "echo hi; counting-threads"))
    return [said, await bytesLeft()]
  },
}

export type DiskChecks = typeof diskChecks
Object.assign(globalThis, { diskChecks })
