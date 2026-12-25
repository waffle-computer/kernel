/** The page's side of a system that has started. A page loads it, with all that it needs, only when a runtime starts. */
import { WatchesInRust } from "../../core.ts"
import type { Life, Machine, Started } from "../api/page.ts"
import { PageWatches } from "../page-watch.ts"
import { unlessAborted } from "./aborts.ts"
import { Notices } from "./notices.ts"
import { PageProcess } from "./process.ts"
import { PageStore } from "./store.ts"

/** The page becomes a process of the system. Whoever asks for this ends the system when it fails. */
export async function furnished(machine: Machine, life: Life): Promise<Started> {
  const { kernel, files, image, watches, core } = machine
  const notices = new Notices(kernel.words)
  try {
    const opening = PageProcess.open(kernel, files, image, notices, life, core)
    const process = await unlessAborted(opening, life.signal)
    const openWatches = (): PageWatches =>
      new PageWatches(kernel, files, watches()!, core && new WatchesInRust(core))
    return { ...machine, notices, process, store: new PageStore(files), openWatches }
  } catch (error) {
    notices.stop()
    throw error
  }
}
