/** The page's process on real tables, without programs. A test plays the program, because the page has both ends of each pipe. */
import { SystemImage } from "../../../../../kernel/late/system-image.ts"
import { Notices } from "../../../../../kernel/page/own/notices.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import { Files, Kernel, kernelLayout, newMemory, PAGE_OWNER, SharedStore } from "../../../core.ts"

const SIZES = { pages: 512, processes: 32 }

export interface OwnPage {
  readonly process: PageProcess
  /** Processes, open files, pipes and blocks in use. */
  counts(): ReturnType<Kernel["counts"]>
  stop(): Promise<void>
}
export async function openPage(): Promise<OwnPage> {
  const at = kernelLayout(SIZES)
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const kernel = new Kernel(memory, at, PAGE_OWNER)
  const files = new Files(memory, at, PAGE_OWNER + 1)
  files.lock.mayPark = kernel.mutex.mayPark = false
  const image = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })
  const notices = new Notices(kernel.words)
  const process = await PageProcess.open(kernel, files, image, notices)
  return {
    process,
    counts: () => kernel.counts(),
    async stop() {
      await process.stop()
      notices.stop()
    },
  }
}
