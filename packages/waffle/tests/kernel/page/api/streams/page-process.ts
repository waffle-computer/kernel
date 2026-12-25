/** The page's process on real tables, without programs. A test plays the program, because the page has both ends of each pipe. */
import { Notices } from "../../../../../kernel/page/own/notices.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import type { Kernel, PageInRust } from "../../../core.ts"
import { machineOf } from "../life/machine.ts"

export interface OwnPage {
  readonly process: PageProcess
  readonly kernel: Kernel
  /** Nothing when all of it is in TypeScript. */
  readonly core: PageInRust | undefined
  /** Processes, open files, pipes and blocks in use. */
  counts(): ReturnType<Kernel["counts"]>
  stop(): Promise<void>
}
export async function openPage(): Promise<OwnPage> {
  const { core, kernel, files, image } = machineOf()
  const notices = new Notices(kernel.words)
  const { signal } = new AbortController()
  const life = { signal, ending: signal }
  const process = await PageProcess.open(kernel, files, image, notices, life, core)
  return {
    process,
    kernel,
    core,
    counts: () => kernel.counts(),
    async stop() {
      await process.stop()
      notices.stop()
    },
  }
}
