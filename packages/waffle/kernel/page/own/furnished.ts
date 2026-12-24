/** The page's side of a system that has started. A page loads it, with all that it needs, only when a runtime starts. */
import { vouchForAll } from "../api/catalog/receipts.ts"
import type { Life, Machine, Started } from "../api/page.ts"
import { PageWatches } from "../page-watch.ts"
import { unlessAborted } from "./aborts.ts"
import { Notices } from "./notices.ts"
import { PageProcess } from "./process.ts"
import { PageStore } from "./store.ts"

/** The page becomes a process of the system. Whoever asks for this ends the system when it fails. */
export async function furnished(machine: Machine, life: Life): Promise<Started> {
  const { kernel, files, image, watches } = machine
  const notices = new Notices(kernel.words)
  try {
    vouchForAll(image, life.plan.receipts)
    const opening = PageProcess.open(kernel, files, image, notices, life)
    const process = await unlessAborted(opening, life.signal)
    const openWatches = (): PageWatches => new PageWatches(kernel, files, watches()!)
    return { ...machine, notices, process, store: new PageStore(files), openWatches }
  } catch (error) {
    notices.stop()
    throw error
  }
}
