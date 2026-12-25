/** The page's process on real tables, without programs. A test plays the program, because the page has both ends of each pipe. */
import { Notices } from "../../../../../kernel/page/own/notices.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import type { Kernel } from "../../../core.ts"
import { machineOf } from "../life/machine.ts"

export interface OwnPage {
  readonly process: PageProcess
  readonly kernel: Kernel
  /** Processes, open files, pipes and blocks in use. */
  counts(): ReturnType<Kernel["counts"]>
  stop(): Promise<void>
}
export async function openPage(): Promise<OwnPage> {
  const { kernel, files, image, core } = machineOf()
  const notices = new Notices(kernel.words)
  const { signal } = new AbortController()
  const life = { signal, ending: signal }
  const process = await PageProcess.open(kernel, files, image, notices, life, core)
  return {
    process,
    kernel,
    counts: () => kernel.counts(),
    async stop() {
      await process.stop()
      notices.stop()
    },
  }
}
