/** The page's side of a system that has started. A page loads it, with all that it needs, only when a runtime starts. */
import type { Life, Machine, Started } from "../api/page.ts"
import { PageWatches } from "../page-watch.ts"
import { unlessAborted } from "./aborts.ts"
import { layOut } from "./mounts/layout.ts"
import { Mounts } from "./mounts/mounts.ts"
import { Notices } from "./notices.ts"
import { PageProcess } from "./process.ts"
import { PageStore } from "./store.ts"

/** The page becomes a process of the system. Whoever asks for this ends the system when it fails. */
export async function furnished(
  machine: Machine,
  life: Life,
  onError: (error: unknown) => void,
): Promise<Started> {
  const { kernel, files, image, watches } = machine
  const { plan, signal } = life
  const store = new PageStore(files)
  const mounts = new Mounts(files, store.tree, plan.mounts.budgetBytes)
  // Before the page's process, which has something of `/dev` open.
  await unlessAborted(layOut({ files, mounts }, plan.mounts, onError), signal)
  const notices = new Notices(kernel.words)
  try {
    const opening = PageProcess.open(kernel, files, image, notices, life)
    const process = await unlessAborted(opening, signal)
    const { rootMode } = plan.mounts
    // The page's process has the root open by now, so it may be one that nobody can list.
    if (rootMode !== undefined) await unlessAborted(store.tree.chmod("/", rootMode), signal)
    const openWatches = (): PageWatches => new PageWatches(kernel, files, watches()!)
    return { ...machine, mounts, notices, process, store, openWatches }
  } catch (error) {
    notices.stop()
    throw error
  }
}
